import type { IsoTimestamp, ProjectId, SeatId } from "./ids";

export type ActivityKind =
  | "turn_started"
  | "turn_completed"
  | "agent_wake_started"
  | "agent_wake_waiting"
  | "scheduled_wake_started"
  | "scheduled_wake_skipped"
  | "approval_requested"
  | "approval_resolved"
  | "subagent_spawned"
  | "subagent_finished"
  | "whiteboard_updated"
  | "treat_given"
  | "arcade_record"
  | "build_edited"
  | "room_spoke";

export interface ActivityEntry {
  id: string;
  kind: ActivityKind;
  createdAt: IsoTimestamp;
  projectId: ProjectId | null;
  seatId: SeatId | null;
  title: string;
  detail: string | null;
}

export type ActivityWireKind = ActivityKind | "seat_notice";
export type ActivityWireEntry = ActivityEntry | (Omit<ActivityEntry, "kind"> & { kind: "seat_notice" });
