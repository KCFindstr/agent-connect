import type { CampusSnapshot } from "@agc/shared-types";
import { create } from "zustand";

export interface CampusStoreState {
  snapshot: CampusSnapshot | null;
  setSnapshot: (snapshot: CampusSnapshot) => void;
}

export const useCampusStore = create<CampusStoreState>((set) => ({
  snapshot: null,
  setSnapshot: (snapshot) => set({ snapshot }),
}));
