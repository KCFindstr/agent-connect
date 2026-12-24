/** Sandbox auto-wake: a due time holds until reached (no sliding), and consecutive cron minutes never skip. */
import type { SeatAutoWake } from "@acr/shared-types";

import { cronStaggerMs, intervalStaggerMs } from "../../features/auto-wake/autoWakeModel";
import type { LocalClock } from "../../features/auto-wake/cron";
import { SEAT_CLAUDE } from "./constants";
import { noteDemoAutoWakeChange, syncDemoScheduledWakes } from "./autoWake";
import { createDemoWorld, type DemoWorld } from "./world";

function assert(condition: unknown, message: string): asserts condition {
  if (!condition) throw new Error(`demo autoWake: ${message}`);
}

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
  fromWall: (wall) => [Date.UTC(wall.year, wall.month - 1, wall.day, wall.hour, wall.minute)],
};

function configure(world: DemoWorld, autoWake: SeatAutoWake, now: number): void {
  world.snapshot = {
    ...world.snapshot,
    seats: world.snapshot.seats.map((seat) => (seat.seatId === SEAT_CLAUDE ? { ...seat, autoWake } : seat)),
  };
  noteDemoAutoWakeChange(world, SEAT_CLAUDE, now);
}

function dueAt(world: DemoWorld, now: number): string | null {
  syncDemoScheduledWakes(world, now, utc);
  return world.snapshot.runtimes.find((runtime) => runtime.seatId === SEAT_CLAUDE)?.nextScheduledWakeAt ?? null;
}

export function runDemoAutoWakeTests(): { passed: number } {
  let passed = 0;

  // 1. 24 h interval set Monday 20:00 with weekday hours 09:00-18:00: due Wednesday morning, and it stays
  // there on Tuesday evening instead of sliding to Thursday. Once reached, the next one is a day later.
  const world = createDemoWorld("en");
  const monday = Date.parse("2026-12-21T20:00:00Z");
  configure(
    world,
    {
      enabled: true,
      schedule: { kind: "interval", minutes: 1_440 },
      prompt: { kind: "builtin", key: "look_around" },
      activeHours: { startMinute: 540, endMinute: 1_080, weekdays: [1, 2, 3, 4, 5] },
      skipWhenQuiet: true,
    },
    monday,
  );
  const stagger = intervalStaggerMs(SEAT_CLAUDE, 1_440);
  const wednesday = new Date(Date.parse("2026-12-23T09:00:00Z") + stagger).toISOString();
  assert(dueAt(world, monday) === wednesday, `first due ${String(dueAt(world, monday))}`);
  assert(dueAt(world, Date.parse("2026-12-22T20:00:00Z")) === wednesday, "Tuesday 20:00 keeps Wednesday");
  assert(dueAt(world, Date.parse("2026-12-22T23:30:00Z")) === wednesday, "still Wednesday later on");
  const fired = Date.parse(wednesday) + 1_000;
  const thursday = new Date(Date.parse(wednesday) + 24 * 3_600_000).toISOString();
  assert(dueAt(world, fired) === thursday, "after the wake fires, the next is a day later");
  passed += 1;

  // 2. Every minute: a sweep after the staggered fire moves to the very next minute, never skipping one.
  const cronWorld = createDemoWorld("en");
  const start = Date.parse("2026-12-23T09:00:00Z");
  configure(
    cronWorld,
    {
      enabled: true,
      schedule: { kind: "cron", expression: "* * * * *" },
      prompt: { kind: "builtin", key: "look_around" },
      activeHours: null,
      skipWhenQuiet: true,
    },
    start,
  );
  const offset = cronStaggerMs(SEAT_CLAUDE);
  let due = dueAt(cronWorld, start);
  for (let minute = 0; minute < 5; minute += 1) {
    const occurrence = Date.parse(`2026-12-23T09:0${minute}:00Z`);
    assert(due === new Date(occurrence + offset).toISOString(), `minute ${minute} due ${String(due)}`);
    due = dueAt(cronWorld, occurrence + offset + 100);
  }
  passed += 1;

  return { passed };
}
