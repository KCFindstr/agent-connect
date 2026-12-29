/** Opens Guild Workbench views for the current context: the focused tab's seat and project, else the campus selection. */
import type { ProjectId, SeatId } from "@acr/shared-types";

import { translateCurrent } from "../../i18n";
import { findPod, findSeat, liveSeats, seatsInPod, useGuildStore, useUiStore } from "../../stores";
import type { OpenWorkbenchTabInput, OpenWorkbenchTabOptions } from "./workbenchReducer";
import { activeWorkbenchTab } from "./workbenchSelectors";

export type WorkbenchView = "chat" | "project_talk" | "whiteboard" | "artifacts" | "changes" | "activity" | "roster" | "dev_log" | "profile" | "subagents" | "seat_changes" | "treats";

export const WORKBENCH_VIEWS: readonly WorkbenchView[] = ["chat", "project_talk", "whiteboard", "artifacts", "changes", "activity", "roster", "dev_log"];

export interface WorkbenchContext {
  seatId: SeatId | null;
  projectId: ProjectId | null;
}

/** Tab id of the pod's artifact browser (an `artifact` tab that names no single artifact). */
export function artifactBrowserTabId(projectId: ProjectId): string {
  return `artifact:list:${projectId}`;
}

/** The seat and project a view opener should act on right now. */
export function resolveWorkbenchContext(): WorkbenchContext {
  const ui = useUiStore.getState();
  const snapshot = useGuildStore.getState().snapshot;
  const tab = activeWorkbenchTab(ui.workbench);
  const live = liveSeats(snapshot);
  const isLive = (seatId: SeatId | null | undefined): SeatId | null => (live.some((seat) => seat.seatId === seatId) ? (seatId ?? null) : null);

  const tabPodSeat = tab?.projectId ? seatsInPod(snapshot, tab.projectId)[0]?.seatId : undefined;
  const seatId = isLive(tab?.seatId) ?? isLive(tabPodSeat) ?? isLive(ui.selectedSeatId) ?? live[0]?.seatId ?? null;
  const seat = findSeat(snapshot, seatId);
  const tabPod = tab?.projectId ? findPod(snapshot, tab.projectId) : null;
  const projectId = tabPod?.id ?? seat?.projectId ?? snapshot?.projects.find((pod) => pod.orphanedAt === null)?.id ?? null;
  return { seatId, projectId };
}

function openInWorkbench(tab: OpenWorkbenchTabInput, options: OpenWorkbenchTabOptions): boolean {
  useUiStore.getState().openWorkbenchTab(tab, { preview: false, ...options });
  return true;
}

/** Opens (or focuses) the tab for `view`; returns false when the context has nothing to show it for. */
export function openWorkbenchView(view: WorkbenchView, options: OpenWorkbenchTabOptions = {}): boolean {
  const snapshot = useGuildStore.getState().snapshot;
  const { seatId, projectId } = resolveWorkbenchContext();
  const seat = findSeat(snapshot, seatId);
  const pod = findPod(snapshot, projectId);

  switch (view) {
    case "chat":
      return seat ? openInWorkbench({ kind: "seat_chat", seatId: seat.seatId, title: seat.displayName }, options) : false;
    case "changes":
      return pod ? openInWorkbench({ kind: "project_changes", projectId: pod.id, title: pod.name }, options) : false;
    case "seat_changes":
      return seat ? openInWorkbench({ kind: "changes", seatId: seat.seatId, title: seat.displayName }, options) : false;
    case "profile":
      return seat ? openInWorkbench({ kind: "seat_profile", seatId: seat.seatId, title: seat.displayName }, options) : false;
    case "subagents":
      return seat ? openInWorkbench({ kind: "subagents", seatId: seat.seatId, title: seat.displayName }, options) : false;
    case "treats":
      return seat ? openInWorkbench({ kind: "seat_treats", seatId: seat.seatId, title: seat.displayName }, options) : false;
    case "project_talk":
      return pod ? openInWorkbench({ kind: "project_talk", projectId: pod.id, title: pod.name }, options) : false;
    case "whiteboard":
      return pod ? openInWorkbench({ kind: "whiteboard", projectId: pod.id, title: pod.name }, options) : false;
    case "artifacts":
      return pod
        ? openInWorkbench({ id: artifactBrowserTabId(pod.id), kind: "artifact", projectId: pod.id, title: translateCurrent("workbench.rail.artifacts") }, options)
        : false;
    case "activity":
      return openInWorkbench({ kind: "activity", title: translateCurrent("workbench.rail.activity") }, options);
    case "roster":
      return openInWorkbench({ kind: "roster", title: translateCurrent("workbench.rail.roster") }, options);
    case "dev_log":
      return openInWorkbench({ kind: "dev_log", title: translateCurrent("workbench.rail.devLog") }, options);
  }
}
