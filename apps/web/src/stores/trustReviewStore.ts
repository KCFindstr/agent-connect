/** Which project's folder is under trust review. Its own store, so a review can open on top of any modal. */
import type { ProjectId } from "@acr/shared-types";
import { create } from "zustand";

interface TrustReviewState {
  projectId: ProjectId | null;
  open: (projectId: ProjectId) => void;
  close: () => void;
}

export const useTrustReview = create<TrustReviewState>()((set) => ({
  projectId: null,
  open: (projectId) => set({ projectId }),
  close: () => set({ projectId: null }),
}));
