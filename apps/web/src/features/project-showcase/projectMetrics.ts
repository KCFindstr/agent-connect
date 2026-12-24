/**
 * Live Project Showcase telemetry: the daemon's `ProjectWorkspaceSummary` when the transport sends
 * one, otherwise a local derivation from the snapshot, ledgers, and whiteboards (repository facts
 * such as worktrees then stay unknown), plus the Ledger-2 windows behind the budget gauges.
 */
import type { CampusSnapshot, ProjectId, ProjectPod, ProjectWorkspaceSummary, WhiteboardSnapshot } from "@acr/shared-types";
import { useMemo } from "react";

import type { FourLedgersSnapshot, PodUsageWindow } from "../../services";
import { deriveProjectWorkspace, latestArtifactBranch, podUsageWindow } from "../../services";
import { useGuildStore } from "../../stores";
import { integratorLanes } from "../project-talk";
import { useNow } from "../shared/useNow";

const METRICS_TICK_MS = 30_000;

export interface ProjectMetrics {
  workspace: ProjectWorkspaceSummary;
  /** `daemon`: reported in `snapshot.projectWorkspaces`; `derived`: rebuilt locally (no repository facts). */
  source: "daemon" | "derived";
  usage: PodUsageWindow;
  mergeQueueCount: number;
  conflictCount: number;
}

function projectMetrics(
  pod: ProjectPod,
  snapshot: CampusSnapshot,
  ledgers: FourLedgersSnapshot | null,
  whiteboards: Readonly<Record<ProjectId, WhiteboardSnapshot>>,
  now: number,
): ProjectMetrics {
  const usageSamples = ledgers?.usageSamples ?? [];
  const board = whiteboards[pod.id];
  const reported = snapshot.projectWorkspaces?.find((summary) => summary.projectId === pod.id) ?? null;
  const workspace =
    reported ??
    deriveProjectWorkspace(pod, { snapshot, whiteboards, usageSamples, now }, { gitBranch: latestArtifactBranch(board), activeWorktreeCount: 0 });
  // Include retired seats of this pod when aggregating Ledger-2 windows to match Rust budget enforcement.
  const seatIds = new Set(snapshot.seats.filter((seat) => seat.projectId === pod.id).map((seat) => seat.seatId));
  const lanes = integratorLanes(board);
  return {
    workspace,
    source: reported ? "daemon" : "derived",
    usage: podUsageWindow(usageSamples, seatIds, now),
    mergeQueueCount: lanes.queue.length,
    conflictCount: lanes.conflicts.length,
  };
}

export function useProjectMetrics(pod: ProjectPod): ProjectMetrics | null {
  const snapshot = useGuildStore((state) => state.snapshot);
  const ledgers = useGuildStore((state) => state.ledgers);
  const whiteboards = useGuildStore((state) => state.whiteboardsByProject);
  const now = useNow(METRICS_TICK_MS);
  return useMemo(() => (snapshot ? projectMetrics(pod, snapshot, ledgers, whiteboards, now) : null), [pod, snapshot, ledgers, whiteboards, now]);
}
