/**
 * Suggested next prompts, one per seat. Every composer of a seat reads the same suggestion, so each
 * finished turn is asked about once per page. Suggestions stay in memory only and are never sent.
 */
import type { GuildSettings, HarnessKind, PromptPredictionCapability, SeatId } from "@acr/shared-types";
import { create } from "zustand";

import { getClient } from "./guild/support";

export interface PromptPrediction {
  turnId: string;
  /** `null` while the answer is on its way, and when there is nothing to suggest. */
  text: string | null;
  /** Put away for the rest of this turn. */
  dismissed: boolean;
}

export interface PromptPredictionState {
  /** `null` until asked for. Empty on a daemon without the feature. */
  capabilities: readonly PromptPredictionCapability[] | null;
  bySeat: Readonly<Record<SeatId, PromptPrediction>>;
  loadCapabilities: () => Promise<void>;
  /** Asks for this turn until an answer came; later calls for the same turn do nothing. */
  requestPrediction: (seatId: SeatId, turnId: string) => Promise<void>;
  dismissPrediction: (seatId: SeatId) => void;
  /** Drops the seat's suggestion and any answer still on its way (the turn was undone). */
  forgetPrediction: (seatId: SeatId) => void;
  reset: () => void;
}

/** The newest request per seat: an answer to any other one is dropped. */
const latestRequest = new Map<SeatId, number>();
let requestRun = 0;
let capabilityRun = 0;

export const usePromptPredictionStore = create<PromptPredictionState>()((set, get) => ({
  capabilities: null,
  bySeat: {},

  loadCapabilities: async () => {
    const run = ++capabilityRun;
    let capabilities: readonly PromptPredictionCapability[];
    try {
      capabilities = await getClient().listPromptPredictionCapabilities();
    } catch {
      capabilities = get().capabilities ?? [];
    }
    if (run === capabilityRun) set({ capabilities });
  },

  requestPrediction: async (seatId, turnId) => {
    if (get().bySeat[seatId]?.turnId === turnId) return;
    const request = ++requestRun;
    latestRequest.set(seatId, request);
    set((state) => ({ bySeat: { ...state.bySeat, [seatId]: { turnId, text: null, dismissed: false } } }));
    let text: string | null;
    try {
      text = await getClient().predictNextPrompt(seatId, turnId);
    } catch {
      // The answer got lost, not refused: coming back to the chat may ask again. The daemon keeps one
      // result per turn, so that costs nothing extra. A missing suggestion is not worth an error message.
      if (latestRequest.get(seatId) === request) get().forgetPrediction(seatId);
      return;
    }
    if (latestRequest.get(seatId) !== request || !text?.trim()) return;
    set((state) => {
      const current = state.bySeat[seatId];
      return current ? { bySeat: { ...state.bySeat, [seatId]: { ...current, text } } } : state;
    });
  },

  dismissPrediction: (seatId) =>
    set((state) => {
      const current = state.bySeat[seatId];
      return current && !current.dismissed ? { bySeat: { ...state.bySeat, [seatId]: { ...current, dismissed: true } } } : state;
    }),

  forgetPrediction: (seatId) => {
    latestRequest.delete(seatId);
    set((state) => {
      if (!(seatId in state.bySeat)) return state;
      const { [seatId]: _forgotten, ...bySeat } = state.bySeat;
      return { bySeat };
    });
  },

  reset: () => {
    latestRequest.clear();
    capabilityRun += 1;
    set({ capabilities: null, bySeat: {} });
  },
}));

/** Whether a CLI suggests prompts now. A device that cannot read the Guild settings uses the daemon's own answer. */
export function isPredictionEnabled(
  capability: PromptPredictionCapability,
  settings: Pick<GuildSettings, "promptPredictions"> | null,
): boolean {
  return settings ? (settings.promptPredictions?.[capability.harness] ?? capability.defaultEnabled) : capability.enabled;
}

/** The saved choices after one switch moved. A choice equal to the default is not kept, so it follows the default. */
export function withPredictionChoice(
  saved: GuildSettings["promptPredictions"],
  capability: PromptPredictionCapability,
  enabled: boolean,
): Partial<Record<HarnessKind, boolean>> {
  const next = { ...saved };
  if (enabled === capability.defaultEnabled) delete next[capability.harness];
  else next[capability.harness] = enabled;
  return next;
}
