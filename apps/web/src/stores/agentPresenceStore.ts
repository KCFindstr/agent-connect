/**
 * What agents are saying and doing on the campus right now, through their `acr_world` tools.
 * Ephemeral by design: lines expire, and an action that waited too long is dropped instead of played late.
 */
import type { SeatId } from "@acr/shared-types";
import { create } from "zustand";

import type { SeatCampusAction } from "../campus/agentActions";
import { speechDurationMs } from "../campus/agentActions";
import { durationFactor, getDevicePref } from "./devicePrefs";

const QUEUE_MAX = 32;
const STALE_MS = 6000;
/** If `world_speak` arrives right after `world_move_to`, hold the bubble briefly so it pops up upon arrival. */
const DEFER_AFTER_MOVE_WINDOW_MS = 1800;
const DEFER_SPEECH_MAX_WAIT_MS = 4500;

export interface SeatSpeech {
  text: string;
  emotion: string | null;
  /** Epoch ms when the bubble goes away. */
  until: number;
}

interface DeferredSpeech {
  text: string;
  emotion: string | null;
  deadline: number;
}

interface AgentPresenceState {
  speech: Readonly<Record<SeatId, SeatSpeech>>;
  deferredSpeech: Readonly<Record<SeatId, DeferredSpeech>>;
  recentMoveAt: Readonly<Record<SeatId, number>>;
  queue: readonly { at: number; action: SeatCampusAction }[];
  /** `world_speak`: blank text clears the bubble. */
  speak: (seatId: SeatId, text: string, emotion: string | null) => void;
  /** Flush any speech deferred while this seat was walking to an errand target. */
  flushDeferredSpeech: (seatId: SeatId) => void;
  /** `world_emote` / `world_move_to`. */
  act: (action: SeatCampusAction) => void;
  takeActions: () => SeatCampusAction[];
  dropExpired: (now: number) => void;
  reset: () => void;
}

export const useAgentPresence = create<AgentPresenceState>()((set, get) => ({
  speech: {},
  deferredSpeech: {},
  recentMoveAt: {},
  queue: [],

  speak: (seatId, raw, emotion) => {
    const text = raw.trim();
    const now = Date.now();
    if (!text) {
      set((state) => {
        const speech = { ...state.speech };
        const deferredSpeech = { ...state.deferredSpeech };
        delete speech[seatId];
        delete deferredSpeech[seatId];
        return { speech, deferredSpeech };
      });
      return;
    }
    const lastMove = get().recentMoveAt[seatId] ?? 0;
    if (now - lastMove <= DEFER_AFTER_MOVE_WINDOW_MS) {
      set((state) => ({
        deferredSpeech: {
          ...state.deferredSpeech,
          [seatId]: { text, emotion, deadline: now + DEFER_SPEECH_MAX_WAIT_MS },
        },
      }));
      return;
    }
    const ms = speechDurationMs(text);
    const stay = ms * durationFactor(getDevicePref("campus.bubbleTime"));
    set((state) => ({
      speech: { ...state.speech, [seatId]: { text, emotion, until: now + stay } },
    }));
    get().act({ kind: "talk", seatId, emotion, seconds: ms / 1000 });
  },

  flushDeferredSpeech: (seatId) => {
    const pending = get().deferredSpeech[seatId];
    if (!pending) return;
    const now = Date.now();
    const ms = speechDurationMs(pending.text);
    const stay = ms * durationFactor(getDevicePref("campus.bubbleTime"));
    set((state) => {
      const deferredSpeech = { ...state.deferredSpeech };
      const recentMoveAt = { ...state.recentMoveAt };
      delete deferredSpeech[seatId];
      delete recentMoveAt[seatId];
      return {
        deferredSpeech,
        recentMoveAt,
        speech: { ...state.speech, [seatId]: { text: pending.text, emotion: pending.emotion, until: now + stay } },
      };
    });
    get().act({ kind: "talk", seatId, emotion: pending.emotion, seconds: ms / 1000 });
  },

  act: (action) =>
    set((state) => {
      const now = Date.now();
      const recentMoveAt =
        action.kind === "move" ? { ...state.recentMoveAt, [action.seatId]: now } : state.recentMoveAt;
      return { recentMoveAt, queue: [...state.queue, { at: now, action }].slice(-QUEUE_MAX) };
    }),

  takeActions: () => {
    const { queue } = get();
    if (queue.length === 0) return [];
    set({ queue: [] });
    const oldest = Date.now() - STALE_MS;
    return queue.filter((entry) => entry.at >= oldest).map((entry) => entry.action);
  },

  dropExpired: (now) => {
    const dueSeats = Object.entries(get().deferredSpeech)
      .filter(([, pending]) => pending.deadline <= now)
      .map(([seatId]) => seatId);
    for (const seatId of dueSeats) get().flushDeferredSpeech(seatId);
    set((state) => {
      const live = Object.entries(state.speech).filter(([, line]) => line.until > now);
      return live.length === Object.keys(state.speech).length ? state : { speech: Object.fromEntries(live) };
    });
  },

  reset: () => set({ speech: {}, deferredSpeech: {}, recentMoveAt: {}, queue: [] }),
}));
