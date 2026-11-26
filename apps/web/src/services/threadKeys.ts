import type { DispatchTarget, ProjectId, SeatId } from "@acr/shared-types";

import type { ChatThreadKey } from "./types";

export function seatThreadKey(seatId: SeatId): ChatThreadKey {
  return seatId;
}

export function childThreadKey(seatId: SeatId, childId: string): ChatThreadKey {
  return `child:${seatId}:${childId}`;
}

export function podThreadKey(projectId: ProjectId): ChatThreadKey {
  return `pod:${projectId}`;
}

/** Chat thread that a dispatch target writes into. */
export function threadKeyForTarget(target: DispatchTarget): ChatThreadKey {
  switch (target.kind) {
    case "seat":
      return seatThreadKey(target.seatId);
    case "project_talk":
      return podThreadKey(target.projectId);
    case "subagent_direct":
    case "subagent_steer_via_lead":
      return childThreadKey(target.parentSeatId, target.childId);
  }
}
