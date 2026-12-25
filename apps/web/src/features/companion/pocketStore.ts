/** Pocket Companion chat target, shared by the Squad, Campus, and Chat tabs. */
import type { DispatchTarget, ProjectId, SeatId } from "@acr/shared-types";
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

/** The Pocket conversation a message to `target` belongs to. */
export function pocketTargetFor(target: DispatchTarget): PocketChatTarget {
  switch (target.kind) {
    case "project_talk":
      return { kind: "pod", projectId: target.projectId };
    case "seat":
      return { kind: "seat", seatId: target.seatId };
    default:
      return { kind: "child", seatId: target.parentSeatId, childId: target.childId };
  }
}

/** Jump to a Pocket tab, dismissing any open shell overlays and optionally retargeting the chat thread first. */
export function goToPocketTab(tab: MobileTab, chatTarget?: PocketChatTarget): void {
  if (chatTarget) usePocketStore.getState().setChatTarget(chatTarget);
  const ui = useUiStore.getState();
  ui.dismissShellOverlays();
  ui.setMobileTab(tab);
}
