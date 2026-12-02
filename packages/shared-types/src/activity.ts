import type { IsoTimestamp, ProjectId, SeatId } from "./ids";

export type ActivityKind =
  | "turn_started"
  | "turn_completed"
  | "approval_requested"
  | "approval_resolved"
  | "subagent_spawned"
  | "subagent_finished"
  | "whiteboard_updated"
  | "reward_granted"
  | "build_edited";

export interface ActivityEntry {
  id: string;
  kind: ActivityKind;
  createdAt: IsoTimestamp;
  projectId: ProjectId | null;
  seatId: SeatId | null;
  title: string;
  detail: string | null;
}
