import type { IsoTimestamp, ProjectId } from "./ids";

export type ActionTarget = { kind: "seat"; seatId: string } | { kind: "family"; family: string } | { kind: "lead" } | { kind: "project_talk" };
export type ActionBrokenReason = "seat_missing" | "family_missing";
export type ActionRunState = "running" | "succeeded" | "failed" | "stopped" | "interrupted";

export interface ActionStep {
  target: ActionTarget;
  text: string;
  /** Send this prompt only once the turn the previous prompt started has ended. */
  waitForPrevious: boolean;
}

export interface ActionInput {
  key: string;
  label: string;
  defaultValue: string;
}

export interface ActionRun {
  runId: string;
  actionId: string;
  projectId: ProjectId;
  state: ActionRunState;
  /** Prompts handed to their agents so far, out of the quest's steps. */
  stepsSent: number;
  startedAt: IsoTimestamp;
  endedAt: IsoTimestamp | null;
  operationIds: string[];
}

export interface ActionFields {
  name: string;
  icon: string | null;
  steps: ActionStep[];
  inputs: ActionInput[];
}

export interface ProjectAction extends ActionFields {
  id: string;
  projectId: ProjectId;
  state: "ok" | "broken";
  brokenReason: ActionBrokenReason | null;
  revision: number;
  position: number;
  lastRun: ActionRun | null;
  createdAt: IsoTimestamp;
  updatedAt: IsoTimestamp;
}

export type SaveProjectAction = ActionFields & {
  id?: string;
  expectedRevision?: number;
  projectId: ProjectId;
};

export interface RunProjectAction {
  id: string;
  inputs: Record<string, string>;
}

export interface ProjectActionRunsQuery {
  actionId: string;
  cursor?: string;
  limit?: number;
}
