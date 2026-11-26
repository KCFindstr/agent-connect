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
import { useUiStore } from "./uiStore";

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

/** Right inset the open Inspector covers on the canvas (0 when closed). */
export function useCanvasRightInset(isDesktop: boolean): number {
  return useUiStore((state) => (state.inspectorOpen && isDesktop ? state.inspectorWidthPx : 0));
}
