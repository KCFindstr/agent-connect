/**
 * React hooks over the stores. Selectors only return stable references (or primitives); derived
 * collections are memoized on their source references so Zustand never sees a fresh object.
 */
import type {
  ApprovalRecord,
  ProjectId,
  ProjectPod,
  SeatId,
  SeatInstance,
  SeatRuntimeSnapshot,
  SubagentSummary,
} from "@acr/shared-types";
import { useMemo } from "react";

import { useViewport } from "../hooks";
import { useI18n } from "../i18n";
import { workbenchRightInsetPx } from "../features/workbench/workbenchChrome";
import type { ChatEntry, ChatThreadKey, MentionDirectoryEntry } from "../services";
import { buildMentionDirectory } from "../services";
import { NON_MODAL_DRAWER_CAMPUS_GUTTER_PX, clampRightDrawerWidth } from "../ui/lib/drawerBounds";
import { useGuildStore } from "./guildStore";
import {
  activeSeatCounts,
  collectPendingApprovals,
  findPod,
  findRuntime,
  findSeat,
  findSubagent,
  isCliOpen,
  liveSeats,
  parkedCli,
  seatApprovals,
  userNickname,
} from "./selectors";
import {
  INSPECTOR_MAX_WIDTH_PX,
  INSPECTOR_MIN_WIDTH_PX,
  PROJECT_TALK_DRAWER_WIDTH_PX,
  useUiStore,
} from "./uiStore";

const EMPTY_THREAD: readonly ChatEntry[] = Object.freeze([]);

/** What to call the user: the nickname from Settings, or the default title without one. */
export function useUserName(): string {
  const { t } = useI18n();
  return useGuildStore((state) => userNickname(state.settings)) || t("chat.guildMaster");
}

export function useSeat(seatId: SeatId | null): SeatInstance | null {
  return useGuildStore((state) => findSeat(state.snapshot, seatId));
}

export function useRuntime(seatId: SeatId | null): SeatRuntimeSnapshot | null {
  return useGuildStore((state) => findRuntime(state.snapshot, seatId));
}

export function usePod(projectId: ProjectId | null): ProjectPod | null {
  return useGuildStore((state) => findPod(state.snapshot, projectId));
}

export function useSubagent(seatId: SeatId | null, childId: string | null): SubagentSummary | null {
  return useGuildStore((state) => findSubagent(state.snapshot, seatId, childId));
}

export function useLiveSeats(): SeatInstance[] {
  const snapshot = useGuildStore((state) => state.snapshot);
  return useMemo(() => liveSeats(snapshot), [snapshot]);
}

export function usePendingApprovals(): ApprovalRecord[] {
  const snapshot = useGuildStore((state) => state.snapshot);
  return useMemo(() => collectPendingApprovals(snapshot), [snapshot]);
}

export function useSeatApprovals(seatId: SeatId | null, childId: string | null): ApprovalRecord[] {
  const snapshot = useGuildStore((state) => state.snapshot);
  return useMemo(() => (seatId ? seatApprovals(snapshot, seatId, childId) : []), [snapshot, seatId, childId]);
}

export function useActiveSeatCounts(projectId?: ProjectId): { active: number; total: number } {
  const snapshot = useGuildStore((state) => state.snapshot);
  return useMemo(() => activeSeatCounts(snapshot, projectId), [snapshot, projectId]);
}

/** Which of these agents have a CLI open: at rest, so an action may close it first, or busy with a turn or background work. */
export function useOpenClis(seatIds: readonly SeatId[]): { idle: SeatInstance[]; busy: SeatInstance[] } {
  const snapshot = useGuildStore((state) => state.snapshot);
  const idle: SeatInstance[] = [];
  const busy: SeatInstance[] = [];
  for (const seatId of seatIds) {
    const seat = findSeat(snapshot, seatId);
    const runtime = findRuntime(snapshot, seatId);
    if (seat && isCliOpen(runtime)) (parkedCli(runtime)?.busy === false ? idle : busy).push(seat);
  }
  return { idle, busy };
}

export function useChatThread(threadKey: ChatThreadKey | null): readonly ChatEntry[] {
  return useGuildStore((state) => (threadKey ? (state.chatByThread[threadKey] ?? EMPTY_THREAD) : EMPTY_THREAD));
}

export function useMentionDirectory(): MentionDirectoryEntry[] {
  const snapshot = useGuildStore((state) => state.snapshot);
  return useMemo(() => buildMentionDirectory(snapshot?.seats ?? [], snapshot?.projects ?? []), [snapshot]);
}

/**
 * Right inset covered by whichever right-hand surface (the docked Guild Workbench, Inspector, or Project
 * Talk) is actually rendered on desktop. The canvas camera, the edge HUD overlay (and so
 * `TopRightOrbCluster`), and minimap panning all read this one value so they shift in lockstep. The 3D
 * canvas itself never resizes: only its camera framing and the HUD move.
 */
export function useCanvasRightInset(isDesktop: boolean): number {
  const { width: viewportWidth } = useViewport();
  const inspectorOpen = useUiStore((state) => state.inspectorOpen);
  const selectedSeatId = useUiStore((state) => state.selectedSeatId);
  const inspectorWidthPx = useUiStore((state) => state.inspectorWidthPx);
  const projectTalkPodId = useUiStore((state) => state.projectTalkPodId);
  const workbenchInset = useUiStore((state) => workbenchRightInsetPx(state, viewportWidth));
  const hasSeat = useGuildStore((state) => findSeat(state.snapshot, selectedSeatId) !== null);
  const hasPod = useGuildStore((state) => findPod(state.snapshot, projectTalkPodId) !== null);
  const maxSafeInset = Math.max(0, viewportWidth - NON_MODAL_DRAWER_CAMPUS_GUTTER_PX);
  // Tablet drawers are bottom sheets, but the workbench is a right overlay at every width the campus shows.
  if (!isDesktop) return Math.min(workbenchInset, maxSafeInset);
  const clampedInspectorWidth = clampRightDrawerWidth(
    inspectorWidthPx,
    viewportWidth,
    INSPECTOR_MIN_WIDTH_PX,
    INSPECTOR_MAX_WIDTH_PX,
    false,
  );
  const drawerInset =
    inspectorOpen && hasSeat ? clampedInspectorWidth : projectTalkPodId !== null && hasPod ? PROJECT_TALK_DRAWER_WIDTH_PX : 0;
  return Math.min(Math.max(drawerInset, workbenchInset), maxSafeInset);
}
