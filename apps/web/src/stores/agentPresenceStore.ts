/**
 * What agents are saying and doing on the campus right now, through their `acr_world` tools.
 * Ephemeral by design: lines expire, and an action that waited too long is dropped instead of played late.
 */
import type { SeatId } from "@acr/shared-types";
import { create } from "zustand";

import type { SeatCampusAction } from "../campus/agentActions";
import { speechDurationMs } from "../campus/agentActions";

const QUEUE_MAX = 32;
const STALE_MS = 6000;

export interface SeatSpeech {
  text: string;
  emotion: string | null;
  /** Epoch ms when the bubble goes away. */
  until: number;
}

interface AgentPresenceState {
  speech: Readonly<Record<SeatId, SeatSpeech>>;
  queue: readonly { at: number; action: SeatCampusAction }[];
  /** `world_speak`: blank text clears the bubble. */
  speak: (seatId: SeatId, text: string, emotion: string | null) => void;
  /** `world_emote` / `world_move_to`. */
  act: (action: SeatCampusAction) => void;
  takeActions: () => SeatCampusAction[];
  dropExpired: (now: number) => void;
  reset: () => void;
}

export const useAgentPresence = create<AgentPresenceState>()((set, get) => ({
  speech: {},
  queue: [],

  speak: (seatId, raw, emotion) => {
    const text = raw.trim();
    const ms = speechDurationMs(text);
    set((state) => {
      const speech = { ...state.speech };
      if (text) speech[seatId] = { text, emotion, until: Date.now() + ms };
      else delete speech[seatId];
      return { speech };
    });
    if (text) get().act({ kind: "talk", seatId, emotion, seconds: ms / 1000 });
  },

  act: (action) => set((state) => ({ queue: [...state.queue, { at: Date.now(), action }].slice(-QUEUE_MAX) })),

  takeActions: () => {
    const { queue } = get();
    if (queue.length === 0) return [];
    set({ queue: [] });
    const oldest = Date.now() - STALE_MS;
    return queue.filter((entry) => entry.at >= oldest).map((entry) => entry.action);
  },

  dropExpired: (now) =>
    set((state) => {
      const live = Object.entries(state.speech).filter(([, line]) => line.until > now);
      return live.length === Object.keys(state.speech).length ? state : { speech: Object.fromEntries(live) };
    }),

  reset: () => set({ speech: {}, queue: [] }),
}));
