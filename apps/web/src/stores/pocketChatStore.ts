/** The one conversation the phone shell shows in its Chat tab. */
import type { ProjectId, SeatId } from "@acr/shared-types";
import { create } from "zustand";

export type PocketChatTarget =
  | { kind: "seat"; seatId: SeatId }
  | { kind: "child"; seatId: SeatId; childId: string }
  | { kind: "pod"; projectId: ProjectId };

interface PocketStore {
  chatTarget: PocketChatTarget | null;
  setChatTarget: (target: PocketChatTarget | null) => void;
}

export const usePocketStore = create<PocketStore>()((set) => ({
  chatTarget: null,
  setChatTarget: (target) => set({ chatTarget: target }),
}));
