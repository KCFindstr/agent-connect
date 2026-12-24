/** Sandbox mirror of per-agent auto-wake: daemon-style validation and a live `nextScheduledWakeAt` per seat. */
import {
  AUTO_WAKE_MAX_INTERVAL_MINUTES,
  AUTO_WAKE_MAX_PROMPT_CHARS,
  AUTO_WAKE_MIN_INTERVAL_MINUTES,
  type SeatAutoWake,
  type SeatId,
} from "@acr/shared-types";

import { autoWakeSuppression, cronStaggerMs, normalizeSeatAutoWake, previewNextWake } from "../../features/auto-wake/autoWakeModel";
import { normalizeCronExpression, validateCron, type LocalClock } from "../../features/auto-wake/cron";
import { DaemonClientError } from "../errors";
import type { DemoWorld } from "./world";

function invalid(message: string): never {
  throw new DaemonClientError("INVALID_INPUT", message);
}

/** Validates like the daemon (even when Off) and returns the stored form (trimmed cron, sorted weekdays). */
export function normalizeDemoAutoWake(config: SeatAutoWake | null): SeatAutoWake | null {
  if (config === null) return null;
  const { schedule, prompt, activeHours } = config;
  if (prompt.kind === "custom" && (prompt.text.trim() === "" || Array.from(prompt.text).length > AUTO_WAKE_MAX_PROMPT_CHARS)) {
    invalid(`autoWake custom prompt must be 1..=${AUTO_WAKE_MAX_PROMPT_CHARS} characters`);
  }
  let hours = activeHours;
  if (hours !== null) {
    const { startMinute, endMinute, weekdays } = hours;
    if (![startMinute, endMinute].every((minute) => Number.isInteger(minute) && minute >= 0 && minute < 1_440) || startMinute === endMinute) {
      invalid("Invalid autoWake.activeHours range");
    }
    if (weekdays.length === 0 || weekdays.some((day) => !Number.isInteger(day) || day < 1 || day > 7)) {
      invalid("Invalid autoWake.activeHours weekdays");
    }
    hours = { startMinute, endMinute, weekdays: [...new Set(weekdays)].sort((a, b) => a - b) };
  }
  if (schedule.kind === "interval") {
    const { minutes } = schedule;
    if (!Number.isInteger(minutes) || minutes < AUTO_WAKE_MIN_INTERVAL_MINUTES || minutes > AUTO_WAKE_MAX_INTERVAL_MINUTES) {
      invalid(`autoWake interval must be between ${AUTO_WAKE_MIN_INTERVAL_MINUTES} and ${AUTO_WAKE_MAX_INTERVAL_MINUTES} minutes`);
    }
    return { ...config, activeHours: hours };
  }
  const error = validateCron(schedule.expression, { activeHours: hours });
  if (error) invalid(error.code === "never_matches" ? "autoWake cron schedule never matches" : `Invalid autoWake cron expression (${error.code})`);
  return { ...config, schedule: { kind: "cron", expression: normalizeCronExpression(schedule.expression) }, activeHours: hours };
}

/** Simulated daemon state for one seat: the interval anchor, the last consumed cron occurrence, the due wake. */
interface DemoWakeState {
  /** The config this state was computed for; any change starts over. */
  key: string;
  lastActivityMs: number;
  lastOccurrenceMs: number | null;
  dueMs: number | null;
}

interface DemoWakeBook {
  states: Map<SeatId, DemoWakeState>;
  /** When a seat's config was last saved (its interval counts from then). */
  edits: Map<SeatId, number>;
}

type WakeWorld = Pick<DemoWorld, "snapshot">;

const books = new WeakMap<WakeWorld, DemoWakeBook>();

function bookOf(world: WakeWorld): DemoWakeBook {
  let book = books.get(world);
  if (!book) {
    book = { states: new Map(), edits: new Map() };
    books.set(world, book);
  }
  return book;
}

/** An edited schedule counts from now, like a fresh config on the daemon. */
export function noteDemoAutoWakeChange(world: WakeWorld, seatId: SeatId, now: number = Date.now()): void {
  const book = bookOf(world);
  book.states.delete(seatId);
  book.edits.set(seatId, now);
}

/**
 * Recompute every runtime's `nextScheduledWakeAt` with the same scheduler the Profile preview uses. A due
 * time holds until it is reached (a wake deferred into active hours never slides); reaching it "fires" the
 * wake: the interval restarts from that instant, and a cron schedule moves past the consumed occurrence.
 */
export function syncDemoScheduledWakes(world: WakeWorld, now: number = Date.now(), clock?: LocalClock): void {
  const projects = new Map(world.snapshot.projects.map((pod) => [pod.id, pod]));
  const seats = new Map(world.snapshot.seats.map((seat) => [seat.seatId, seat]));
  const book = bookOf(world);
  let changed = false;
  const runtimes = world.snapshot.runtimes.map((runtime) => {
    const seat = seats.get(runtime.seatId);
    const config = seat ? normalizeSeatAutoWake(seat.autoWake) : null;
    let next: string | null = null;
    if (seat && config?.enabled) {
      const key = JSON.stringify(config);
      let state = book.states.get(seat.seatId);
      if (!state || state.key !== key) {
        state = { key, lastActivityMs: book.edits.get(seat.seatId) ?? now, lastOccurrenceMs: null, dueMs: null };
        book.states.set(seat.seatId, state);
      }
      if (autoWakeSuppression(seat, projects.get(seat.projectId) ?? null, runtime) !== null) {
        state.dueMs = null;
      } else {
        if (state.dueMs !== null && state.dueMs <= now) {
          if (config.schedule.kind === "interval") state.lastActivityMs = state.dueMs;
          else state.lastOccurrenceMs = state.dueMs - cronStaggerMs(seat.seatId);
          state.dueMs = null;
        }
        state.dueMs ??= previewNextWake(config, {
          seatId: seat.seatId,
          nowMs: now,
          lastActivityMs: state.lastActivityMs,
          lastOccurrenceMs: state.lastOccurrenceMs,
          clock,
        });
        next = state.dueMs === null ? null : new Date(state.dueMs).toISOString();
      }
    }
    if ((runtime.nextScheduledWakeAt ?? null) === next) return runtime;
    changed = true;
    return { ...runtime, nextScheduledWakeAt: next };
  });
  if (changed) world.snapshot = { ...world.snapshot, runtimes };
}
