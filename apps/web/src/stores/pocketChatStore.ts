/** The one conversation the phone shell shows in its Chat tab, or a side chat in place of its agent's. */
import type { ProjectId, SeatId } from "@acr/shared-types";
import { create } from "zustand";

export type PocketChatTarget =
  | { kind: "seat"; seatId: SeatId }
  | { kind: "child"; seatId: SeatId; childId: string }
  | { kind: "pod"; projectId: ProjectId };

interface PocketStore {
  chatTarget: PocketChatTarget | null;
  btwId: string | null;
  setChatTarget: (target: PocketChatTarget | null, btwId?: string) => void;
}

export const usePocketStore = create<PocketStore>()((set) => ({
  chatTarget: null,
  btwId: null,
  setChatTarget: (chatTarget, btwId) => set({ chatTarget, btwId: btwId ?? null }),
}));
