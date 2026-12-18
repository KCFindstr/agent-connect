/** Pocket Companion chat target, shared by the Squad, Campus, and Chat tabs. */
import type { ProjectId, SeatId } from "@acr/shared-types";
import { create } from "zustand";

import { childThreadKey, podThreadKey, seatThreadKey } from "../../services";
import type { MobileTab } from "../../stores";
import { useUiStore } from "../../stores";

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

export function chatTargetKey(target: PocketChatTarget): string {
  switch (target.kind) {
    case "seat":
      return seatThreadKey(target.seatId);
    case "child":
      return childThreadKey(target.seatId, target.childId);
    case "pod":
      return podThreadKey(target.projectId);
  }
}

/** Jump to a Pocket tab, dismissing any open shell overlays and optionally retargeting the chat thread first. */
export function goToPocketTab(tab: MobileTab, chatTarget?: PocketChatTarget): void {
  if (chatTarget) usePocketStore.getState().setChatTarget(chatTarget);
  const ui = useUiStore.getState();
  ui.dismissShellOverlays();
  ui.setMobileTab(tab);
}
