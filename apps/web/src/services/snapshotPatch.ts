/** Pure immutable `CampusSnapshot` patch helpers (shared by optimistic store updates and the sandbox). */
import type {
  ApprovalRecord,
  CampusSnapshot,
  ProjectId,
  ProjectPod,
  SeatId,
  SeatInstance,
  SeatRuntimeSnapshot,
} from "@acr/shared-types";

export function patchSeat(snapshot: CampusSnapshot, seatId: SeatId, patch: Partial<SeatInstance>): CampusSnapshot {
  return {
    ...snapshot,
    seats: snapshot.seats.map((seat) => (seat.seatId === seatId ? { ...seat, ...patch } : seat)),
  };
}

export function patchPod(snapshot: CampusSnapshot, projectId: ProjectId, patch: Partial<ProjectPod>): CampusSnapshot {
  return {
    ...snapshot,
    projects: snapshot.projects.map((pod) => (pod.id === projectId ? { ...pod, ...patch } : pod)),
  };
}

export function patchRuntime(
  snapshot: CampusSnapshot,
  seatId: SeatId,
  update: (runtime: SeatRuntimeSnapshot) => SeatRuntimeSnapshot,
): CampusSnapshot {
  return {
    ...snapshot,
    runtimes: snapshot.runtimes.map((runtime) =>
      runtime.seatId === seatId ? { ...update(runtime), updatedAt: new Date().toISOString() } : runtime,
    ),
  };
}

export function findApproval(snapshot: CampusSnapshot | null, approvalId: string): ApprovalRecord | null {
  for (const runtime of snapshot?.runtimes ?? []) {
    const match = runtime.pendingApprovals.find((approval) => approval.approvalId === approvalId);
    if (match) return match;
  }
  return null;
}

/** Remove a decided approval; the seat leaves `awaiting_approval` once nothing else is pending. */
export function removeApproval(snapshot: CampusSnapshot, approvalId: string): CampusSnapshot {
  const approval = findApproval(snapshot, approvalId);
  if (!approval) return snapshot;
  return patchRuntime(snapshot, approval.seatId, (runtime) => {
    const pendingApprovals = runtime.pendingApprovals.filter((item) => item.approvalId !== approvalId);
    const subagents = runtime.subagents.map((child) =>
      child.childId === approval.childId
        ? { ...child, pendingApprovalCount: Math.max(0, child.pendingApprovalCount - 1) }
        : child,
    );
    const derivedAnimation =
      pendingApprovals.length > 0
        ? "awaiting_approval"
        : runtime.derivedAnimation === "awaiting_approval"
          ? "running_turn"
          : runtime.derivedAnimation;
    return { ...runtime, pendingApprovals, subagents, derivedAnimation };
  });
}

/** Re-insert an approval (rollback after a failed optimistic decision). */
export function restoreApproval(snapshot: CampusSnapshot, approval: ApprovalRecord): CampusSnapshot {
  if (findApproval(snapshot, approval.approvalId)) return snapshot;
  return patchRuntime(snapshot, approval.seatId, (runtime) => ({
    ...runtime,
    pendingApprovals: [...runtime.pendingApprovals, approval],
    derivedAnimation: "awaiting_approval",
  }));
}
