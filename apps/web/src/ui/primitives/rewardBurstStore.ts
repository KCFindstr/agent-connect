import type { SnackType } from "@agc/shared-types";
import { create } from "zustand";

export interface RewardBurstInput {
  snackType: SnackType;
  amount: number;
  recipientName?: string | null;
}

export interface RewardBurst {
  id: string;
  snackType: SnackType;
  amount: number;
  recipientName: string | null;
}

const MAX_CONCURRENT_BURSTS = 3;

interface RewardBurstStoreState {
  bursts: readonly RewardBurst[];
  fireRewardBurst: (input: RewardBurstInput) => string;
  clearRewardBurst: (id: string) => void;
}

let burstSequence = 0;

export const useRewardBurstStore = create<RewardBurstStoreState>()((set) => ({
  bursts: [],
  fireRewardBurst: (input) => {
    burstSequence += 1;
    const burst: RewardBurst = {
      id: `burst-${burstSequence}`,
      snackType: input.snackType,
      amount: input.amount,
      recipientName: input.recipientName ?? null,
    };
    set((state) => ({ bursts: [...state.bursts, burst].slice(-MAX_CONCURRENT_BURSTS) }));
    return burst.id;
  },
  clearRewardBurst: (id) =>
    set((state) => ({ bursts: state.bursts.filter((burst) => burst.id !== id) })),
}));

/** Celebrate a reward from anywhere (e.g. after a `RewardEvent` lands). */
export function fireRewardBurst(input: RewardBurstInput): string {
  return useRewardBurstStore.getState().fireRewardBurst(input);
}
