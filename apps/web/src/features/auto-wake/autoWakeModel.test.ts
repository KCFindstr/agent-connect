/** Interval units and clamping, presets, eligibility, and the next-wake preview (injected UTC clock). */
import { DEFAULT_SEAT_AUTO_WAKE, type AutoWakeActiveHours, type ProjectPod, type SeatAutoWake, type SeatInstance } from "@acr/shared-types";

import {
  autoWakeSuppression,
  clampIntervalMinutes,
  enabledAutoWake,
  formatWakeTime,
  activeHoursFit,
  cronStaggerMs,
  intervalStaggerMs,
  intervalToMinutes,
  normalizeSeatAutoWake,
  presetChoice,
  presetOf,
  previewNextWake,
  relativeWake,
  seatHash,
  snapIntoActiveHours,
  splitIntervalMinutes,
  suggestActiveHours,
} from "./autoWakeModel";
import { nextCronOccurrence, parseCron, type LocalClock } from "./cron";

function assert(condition: unknown, message: string): asserts condition {
  if (!condition) throw new Error(`autoWakeModel: ${message}`);
}

const MIN = 60_000;

const utc: LocalClock = {
  toWall(ms) {
    const date = new Date(ms);
    return {
      year: date.getUTCFullYear(),
      month: date.getUTCMonth() + 1,
      day: date.getUTCDate(),
      hour: date.getUTCHours(),
      minute: date.getUTCMinutes(),
    };
  },
  fromWall(wall) {
    return [Date.UTC(wall.year, wall.month - 1, wall.day, wall.hour, wall.minute)];
  },
};

const MAR_8 = Date.parse("2026-03-08T10:00:00Z");
const NOV_1 = Date.parse("2026-11-01T09:00:00Z");
const laOffset = (ms: number): number => (ms >= MAR_8 && ms < NOV_1 ? -420 : -480);

/** America/Los_Angeles for 2026: PST (UTC-8), PDT (UTC-7) from Mar 8 to Nov 1. */
const la: LocalClock = {
  toWall: (ms) => utc.toWall(ms + laOffset(ms) * MIN),
  fromWall(wall) {
    const naive = Date.UTC(wall.year, wall.month - 1, wall.day, wall.hour, wall.minute);
    return [-420, -480]
      .filter((offset) => laOffset(naive - offset * MIN) === offset)
      .map((offset) => naive - offset * MIN)
      .sort((a, b) => a - b);
  },
};

function seat(patch: Partial<SeatInstance> = {}): SeatInstance {
  return {
    seatId: "seat-1",
    projectId: "proj-1",
    presetId: "preset-claude",
    displayName: "Claude",
    harness: "claude_code",
    canonicalModelFamily: "claude",
    modelSlug: "",
    seatRole: "lead",
    lifecycleState: "active",
    roleMonogram: null,
    seatObjectId: null,
    approvalMode: "manual",
    autonomyMode: "living",
    trustProfile: "user_trusted",
    userPaused: false,
    ...patch,
  };
}

function pod(patch: Partial<ProjectPod> = {}): ProjectPod {
  return {
    id: "proj-1",
    name: "Demo",
    repoPath: null,
    repoTrustHash: null,
    trusted: true,
    defaultApprovalMode: null,
    accentColor: "#8c7ae6",
    shapeGlyph: "diamond",
    collaborationMode: "guild_swarm",
    agentWakes: true,
    agentTurnsPerMinute: 10,
    useWorktrees: false,
    defaultModels: {},
    coordinatorSeatId: null,
    whiteboardObjectId: null,
    policyRevision: 1,
    orphanedAt: null,
    createdAt: "2026-12-12T00:00:00Z",
    ...patch,
  };
}

export function runAutoWakeModelTests(): { passed: number } {
  let passed = 0;

  // 1. Clamping to 5 min .. 365 days, whole minutes.
  assert(clampIntervalMinutes(1) === 5, "lower bound");
  assert(clampIntervalMinutes(600_000) === 525_600, "upper bound");
  assert(clampIntervalMinutes(30.4) === 30, "rounds");
  assert(clampIntervalMinutes(Number.NaN) === 120, "unreadable falls back to 2 hours");
  passed += 1;

  // 2. Unit conversion both ways (stored as minutes, shown in the largest even unit).
  assert(intervalToMinutes(2, "hours") === 120, "2 hours");
  assert(intervalToMinutes(3, "days") === 4_320, "3 days");
  assert(intervalToMinutes(1, "weeks") === 10_080, "1 week");
  assert(intervalToMinutes(365, "days") === 525_600, "365 days");
  assert(intervalToMinutes(53, "weeks") === 525_600, "53 weeks clamps to 365 days");
  assert(intervalToMinutes(0, "minutes") === 5, "0 clamps to 5 min");
  const shown = (minutes: number): string => {
    const { value, unit } = splitIntervalMinutes(minutes);
    return `${value} ${unit}`;
  };
  assert(shown(90) === "90 minutes", "90 min stays in minutes");
  assert(shown(120) === "2 hours", "120 min shows as hours");
  assert(shown(2_880) === "2 days", "2 days");
  assert(shown(20_160) === "2 weeks", "2 weeks");
  assert(shown(525_600) === "365 days", "a year shows as days");
  passed += 1;

  // 3. Presets round-trip; anything else is custom. Toggle-on keeps the stored schedule.
  assert(presetOf({ kind: "interval", minutes: 30 }) === "every30m", "30 min preset");
  assert(presetOf({ kind: "interval", minutes: 360 }) === "every6h", "6 h preset");
  assert(presetOf({ kind: "cron", expression: " 0  9 * * 1-5 " }) === "weekdays9", "normalized cron preset");
  assert(presetOf({ kind: "cron", expression: "0 9 * * 1" }) === "weeklyMon9", "weekly preset");
  assert(presetOf({ kind: "interval", minutes: 45 }) === "customInterval", "custom interval");
  assert(presetOf({ kind: "cron", expression: "0 10 * * *" }) === "customCron", "custom cron");
  assert(enabledAutoWake(null) === DEFAULT_SEAT_AUTO_WAKE, "first toggle uses the default");
  assert(JSON.stringify(enabledAutoWake(null, 45).schedule) === '{"kind":"interval","minutes":45}', "the default interval comes from the settings");
  const kept: SeatAutoWake = { ...DEFAULT_SEAT_AUTO_WAKE, enabled: false, schedule: { kind: "cron", expression: "0 8 * * *" } };
  const restored = enabledAutoWake(kept);
  assert(restored.enabled && restored.schedule.kind === "cron", "toggle-on restores the kept schedule");
  passed += 1;

  // 4. Suppression reasons, in order.
  assert(autoWakeSuppression(seat(), pod()) === null, "eligible");
  assert(autoWakeSuppression(seat({ autonomyMode: "work_focused" }), pod()) === null, "work-focused agents wake on their own schedule");
  assert(autoWakeSuppression(seat({ lifecycleState: "retired", autonomyMode: "silent" }), pod()) === "retired", "retired first");
  assert(autoWakeSuppression(seat({ autonomyMode: "silent", userPaused: true }), pod()) === "silent", "silent");
  assert(autoWakeSuppression(seat({ userPaused: true }), pod()) === "paused", "paused");
  assert(autoWakeSuppression(seat({ userAsleep: true }), pod()) === "asleep", "asleep");
  assert(autoWakeSuppression(seat(), pod({ orphanedAt: "2026-12-12T00:00:00Z" })) === "projectStorage", "storage");
  assert(autoWakeSuppression(seat(), pod({ trusted: false })) === "projectUntrusted", "untrusted");
  assert(autoWakeSuppression(seat(), pod({ agentWakes: false })) === "projectWakesOff", "project wakes off");
  passed += 1;

  // 5. Stagger: FNV-1a over UTF-8, shared vectors with the daemon (interval cap 30 min, cron under 60 s).
  const vectors: readonly [string, number, number, number, number, number][] = [
    ["seat-1", 2_982_539_754, 59_754, 299_754, 299_754, 1_739_754],
    ["seat-claude-lead", 3_055_977_846, 57_846, 297_846, 297_846, 1_377_846],
    ["seat-gpt-lead", 1_778_456_965, 56_965, 56_965, 56_965, 56_965],
  ];
  for (const [id, hash, cron, i30, i120, i525600] of vectors) {
    assert(seatHash(id) === hash, `${id} hash ${seatHash(id)}`);
    assert(cronStaggerMs(id) === cron, `${id} cron stagger`);
    assert(intervalStaggerMs(id, 30) === i30, `${id} 30 min stagger`);
    assert(intervalStaggerMs(id, 120) === i120, `${id} 2 h stagger`);
    assert(intervalStaggerMs(id, 525_600) === i525600, `${id} 1 year stagger`);
  }
  passed += 1;

  // 6. Interval preview: counts from the last activity, never earlier than now + stagger, snapped into hours.
  const now = Date.parse("2026-01-05T10:00:00Z"); // Monday
  const twoHours: SeatAutoWake = { ...DEFAULT_SEAT_AUTO_WAKE };
  assert(previewNextWake(twoHours, { seatId: "seat-1", nowMs: now, clock: utc }) === now + 120 * MIN, "from now when unknown");
  assert(
    previewNextWake(twoHours, { seatId: "seat-1", nowMs: now, lastActivityMs: now - 60 * MIN, clock: utc }) === now + 60 * MIN,
    "from the last turn",
  );
  const stagger = intervalStaggerMs("seat-1", 120);
  assert(
    previewNextWake(twoHours, { seatId: "seat-1", nowMs: now, lastActivityMs: now - 10 * 60 * MIN, clock: utc }) === now + stagger,
    "overdue waits only the stagger",
  );
  const weekly = { ...twoHours, schedule: { kind: "interval", minutes: 10_080 } } as const;
  assert(previewNextWake(weekly, { seatId: "seat-1", nowMs: now, clock: utc }) === now + 10_080 * MIN, "a week out");
  const hours = { startMinute: 9 * 60, endMinute: 18 * 60, weekdays: [1, 2, 3, 4, 5] };
  const late = Date.parse("2026-01-05T19:00:00Z");
  const snapped = snapIntoActiveHours(late, hours, 5 * MIN, utc);
  assert(snapped === Date.parse("2026-01-06T09:05:00Z"), "snaps to the next window start plus stagger");
  assert(snapIntoActiveHours(now, hours, 5 * MIN, utc) === now, "inside the window stays");
  // America/Los_Angeles-style DST (PST -> PDT at 2026-03-08 10:00Z, PDT -> PST at 2026-11-01 09:00Z).
  const iso = (ms: number | null): string | null => (ms === null ? null : new Date(ms).toISOString());
  const pacificSnap = (candidateIso: string, hours: AutoWakeActiveHours, stagger: number): number =>
    snapIntoActiveHours(Date.parse(candidateIso), hours, stagger, la);
  // First 01:50 PDT on Nov 1, Sunday 01:30-01:45: the repeated (second) 01:30 that same night.
  const repeat = pacificSnap("2026-11-01T08:50:00Z", { startMinute: 90, endMinute: 105, weekdays: [7] }, 10 * MIN);
  assert(iso(repeat) === "2026-11-01T09:37:30.000Z", `second 01:30 plus half the window, got ${String(iso(repeat))}`);
  const repeatWall = la.toWall(repeat);
  assert(repeatWall.hour === 1 && repeatWall.minute >= 30 && repeatWall.minute < 45, "inside the window");
  // Mar 8 01:50 PST, Sunday 02:15-02:45 never exists that night: the next Sunday's 02:15 PDT.
  const skipped = pacificSnap("2026-03-08T09:50:00Z", { startMinute: 135, endMinute: 165, weekdays: [7] }, 10 * MIN);
  assert(iso(skipped) === "2026-03-15T09:25:00.000Z", `next Sunday 02:15 PDT plus stagger, got ${String(iso(skipped))}`);
  // Mar 8 01:50 PST, Sunday 02:15-03:05: only 03:00-03:05 exists, so the stagger clamps to 2.5 min.
  const shortened = pacificSnap("2026-03-08T09:50:00Z", { startMinute: 135, endMinute: 185, weekdays: [7] }, 10 * MIN);
  assert(iso(shortened) === "2026-03-08T10:02:30.000Z", `03:00 PDT plus 2.5 min, got ${String(iso(shortened))}`);
  // Nov 1, Sunday 01:55-02:30: at 02:00 PDT the clock falls back to 01:00 PST (outside), so only 5 min
  // of that window exist and seat-1's 6 h stagger clamps to 2.5 min.
  const fallStagger = intervalStaggerMs("seat-1", 360);
  assert(fallStagger === 1_739_754, "seat-1 6 h stagger");
  const cutShort = pacificSnap("2026-11-01T08:40:00Z", { startMinute: 115, endMinute: 150, weekdays: [7] }, fallStagger);
  assert(iso(cutShort) === "2026-11-01T08:57:30.000Z", `01:55 PDT plus 2.5 min, got ${String(iso(cutShort))}`);
  passed += 1;

  // 7. Cron preview: the next occurrence after max(now, last wake), plus at most one minute of stagger.
  const daily: SeatAutoWake = { ...twoHours, schedule: { kind: "cron", expression: "0 9 * * *" } };
  const parsed = parseCron("0 9 * * *");
  assert(parsed.ok, "parses");
  const occurrence = nextCronOccurrence(parsed.spec, now, { clock: utc });
  const fire = previewNextWake(daily, { seatId: "seat-1", nowMs: now, clock: utc });
  assert(occurrence === Date.parse("2026-01-06T09:00:00Z"), "tomorrow 9:00");
  assert(fire === occurrence + cronStaggerMs("seat-1"), "fires at the occurrence plus the cron stagger");
  // Shared vectors: an occurrence whose staggered fire is still ahead is not missed.
  const justAfter = Date.parse("2026-12-23T09:00:01Z");
  const nextMinute = Date.parse("2026-12-23T09:01:00Z");
  const expected: readonly [string, string][] = [["seat-1", "59.754"], ["seat-claude-lead", "57.846"], ["seat-gpt-lead", "56.965"]];
  for (const [id, seconds] of expected) {
    assert(iso(previewNextWake(daily, { seatId: id, nowMs: justAfter, clock: utc })) === `2026-12-23T09:00:${seconds}Z`, `${id} today`);
    assert(iso(previewNextWake(daily, { seatId: id, nowMs: nextMinute, clock: utc })) === `2026-12-24T09:00:${seconds}Z`, `${id} tomorrow`);
  }
  const afterLast = previewNextWake(daily, { seatId: "seat-1", nowMs: now, lastOccurrenceMs: Date.parse("2026-01-06T09:00:00Z"), clock: utc });
  assert(afterLast === Date.parse("2026-01-07T09:00:00Z") + cronStaggerMs("seat-1"), "searches after the consumed occurrence");
  const everyMinute: SeatAutoWake = { ...twoHours, schedule: { kind: "cron", expression: "* * * * *" } };
  const consecutive = previewNextWake(everyMinute, {
    seatId: "seat-1",
    nowMs: Date.parse("2026-12-23T09:01:00.100Z"),
    lastOccurrenceMs: Date.parse("2026-12-23T09:00:00Z"),
    clock: utc,
  });
  assert(iso(consecutive) === "2026-12-23T09:01:59.754Z", "a late sweep never skips the next minute");
  const never: SeatAutoWake = { ...twoHours, schedule: { kind: "cron", expression: "0 0 30 2 *" } };
  assert(previewNextWake(never, { seatId: "seat-1", nowMs: now, clock: utc }) === null, "never matches");
  passed += 1;

  // 8. Display buckets.
  const rel = (minutes: number): string => {
    const value = relativeWake(now + minutes * MIN, now);
    return `${value.count}${value.unit[0] ?? ""}`;
  };
  assert(rel(45) === "45m", "minutes");
  assert(rel(13 * 60) === "13h", "hours");
  assert(rel(5 * 1_440) === "5d", "days");
  assert(rel(0) === "1m", "at least a minute");
  assert(formatWakeTime(now + 3 * 1_440 * MIN, now, "en").length > 0, "formats a weekday time");
  assert(formatWakeTime(now + 400 * 1_440 * MIN, now, "zh-CN").length > 0, "formats a far date");
  passed += 1;

  // 9. Incoming configs: legacy or unknown shapes read as never configured; valid ones are normalized.
  assert(normalizeSeatAutoWake({ intervalMinutes: 30 }) === null, "legacy override");
  assert(normalizeSeatAutoWake({ schedule: { kind: "weekly", day: 1 } }) === null, "unknown schedule kind");
  assert(normalizeSeatAutoWake({ schedule: { kind: "interval", minutes: 0 } }) === null, "out-of-range interval");
  assert(normalizeSeatAutoWake({ schedule: { kind: "cron", expression: "0 9 * * ?" } }) === null, "bad cron");
  assert(normalizeSeatAutoWake(null) === null && normalizeSeatAutoWake("x") === null, "non-objects");
  assert(enabledAutoWake(normalizeSeatAutoWake({ intervalMinutes: 30 })) === DEFAULT_SEAT_AUTO_WAKE, "enabling a legacy value starts from the default");
  const minimal = normalizeSeatAutoWake({ schedule: { kind: "cron", expression: " 0  9 * * 1-5 " } });
  assert(
    minimal !== null && minimal.enabled && minimal.skipWhenQuiet && minimal.activeHours === null &&
      minimal.prompt.kind === "builtin" && minimal.schedule.kind === "cron" && minimal.schedule.expression === "0 9 * * 1-5",
    "defaults fill a minimal config",
  );
  const full = normalizeSeatAutoWake({ ...DEFAULT_SEAT_AUTO_WAKE, enabled: false, activeHours: { startMinute: 60, endMinute: 120, weekdays: [3, 1, 3] } });
  assert(full?.enabled === false && full.activeHours?.weekdays.join(",") === "1,3", "weekdays sorted and deduped");
  passed += 1;

  // 10. Active hours offered for a cron schedule always leave it a wake.
  const nightly = { kind: "cron", expression: "0 22 * * *" } as const;
  assert(!activeHoursFit(nightly, { startMinute: 540, endMinute: 1_080, weekdays: [1, 2, 3, 4, 5] }, now, utc), "default window misses 22:00");
  const offered = suggestActiveHours(nightly, now, utc);
  assert(offered?.startMinute === 22 * 60 && activeHoursFit(nightly, offered, now, utc), "window starts at the cron hour");
  const weekend = { kind: "cron", expression: "0 10 * * 6,0" } as const;
  assert(activeHoursFit(weekend, suggestActiveHours(weekend, now, utc), now, utc), "weekend cron gets every day");
  assert(suggestActiveHours({ kind: "interval", minutes: 60 }, now, utc)?.weekdays.join(",") === "1,2,3,4,5", "interval keeps the default");
  // The logical cron hour, never the DST-shifted 03:00, just before the 2026-03-08 spring-forward.
  const sundayTwoThirty = { kind: "cron", expression: "30 2 * * SUN" } as const;
  const beforeGap = Date.parse("2026-03-08T09:59:00Z");
  const springOffer = suggestActiveHours(sundayTwoThirty, beforeGap, la);
  assert(springOffer?.startMinute === 2 * 60 && activeHoursFit(sundayTwoThirty, springOffer, beforeGap, la), "02:00 window fits");
  passed += 1;

  // 11. Presets are checked against the saved active hours: an incompatible one stays a local draft.
  const overnightHours = { startMinute: 22 * 60, endMinute: 6 * 60, weekdays: [1, 2, 3, 4, 5, 6, 7] };
  const nightOwl = { schedule: { kind: "interval", minutes: 120 }, activeHours: overnightHours } as const;
  const daily9 = presetChoice(nightOwl, "daily9", now, utc);
  assert(daily9.save === null && daily9.draft?.kind === "cron" && daily9.customMode === null, "Daily 09:00 is not sent");
  const every6h = presetChoice(nightOwl, "every6h", now, utc);
  assert(every6h.save?.kind === "interval" && every6h.draft === null, "an interval preset always fits");
  const anyTime = presetChoice({ ...nightOwl, activeHours: null }, "daily9", now, utc);
  assert(anyTime.save?.kind === "cron" && anyTime.draft === null, "no hours, saved at once");
  const fromCron = presetChoice({ schedule: { kind: "cron", expression: "0 9 * * *" }, activeHours: null }, "customInterval", now, utc);
  assert(fromCron.customMode === "interval" && fromCron.save?.kind === "interval", "custom interval seeds a day");
  const cronEditor = presetChoice(nightOwl, "customCron", now, utc);
  assert(cronEditor.customMode === "cron" && cronEditor.save === null && cronEditor.draft === null, "custom cron waits for input");
  passed += 1;

  return { passed };
}
