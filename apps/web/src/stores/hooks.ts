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

import type { ChatEntry, ChatThreadKey, MentionDirectoryEntry } from "../services";
import { buildMentionDirectory } from "../services";
import { useGuildStore } from "./guildStore";
import {
  activeSeatCounts,
  collectPendingApprovals,
  findPod,
  findRuntime,
  findSeat,
  findSubagent,
  guildCoins,
  liveSeats,
  seatApprovals,
} from "./selectors";
import { PROJECT_TALK_DRAWER_WIDTH_PX, useUiStore } from "./uiStore";

const EMPTY_THREAD: readonly ChatEntry[] = Object.freeze([]);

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

export function useGuildCoins(): number {
  return useGuildStore((state) => guildCoins(state.ledgers));
}

export function useChatThread(threadKey: ChatThreadKey | null): readonly ChatEntry[] {
  return useGuildStore((state) => (threadKey ? (state.chatByThread[threadKey] ?? EMPTY_THREAD) : EMPTY_THREAD));
}

export function useMentionDirectory(): MentionDirectoryEntry[] {
  const snapshot = useGuildStore((state) => state.snapshot);
  return useMemo(() => buildMentionDirectory(snapshot?.seats ?? [], snapshot?.projects ?? []), [snapshot]);
}

/** Right inset covered by whichever right-hand drawer (Inspector or Project Talk) is actually rendered on desktop. */
export function useCanvasRightInset(isDesktop: boolean): number {
  const inspectorOpen = useUiStore((state) => state.inspectorOpen);
  const selectedSeatId = useUiStore((state) => state.selectedSeatId);
  const inspectorWidthPx = useUiStore((state) => state.inspectorWidthPx);
  const projectTalkPodId = useUiStore((state) => state.projectTalkPodId);
  const hasSeat = useGuildStore((state) => findSeat(state.snapshot, selectedSeatId) !== null);
  const hasPod = useGuildStore((state) => findPod(state.snapshot, projectTalkPodId) !== null);
  if (!isDesktop) return 0;
  if (inspectorOpen && hasSeat) return inspectorWidthPx;
  if (projectTalkPodId !== null && hasPod) return PROJECT_TALK_DRAWER_WIDTH_PX;
  return 0;
}
