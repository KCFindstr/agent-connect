/** Quest status visuals (tone + shape + label key) and the legal status transitions per card. */
import type { WhiteboardTaskStatus } from "@acr/shared-types";

import type { TranslationKey } from "../../i18n";
import type { ShapeKind, ToneName } from "../../ui";

export const TASK_STATUSES: readonly WhiteboardTaskStatus[] = ["todo", "in_progress", "review", "blocked", "done"];

export interface TaskStatusVisual {
  tone: ToneName;
  shape: ShapeKind;
  labelKey: TranslationKey;
}

export const TASK_STATUS_VISUALS: Readonly<Record<WhiteboardTaskStatus, TaskStatusVisual>> = {
  todo: { tone: "neutral", shape: "circle", labelKey: "whiteboard.task.todo" },
  in_progress: { tone: "sky", shape: "diamond", labelKey: "whiteboard.task.in_progress" },
  review: { tone: "lavender", shape: "hexagon", labelKey: "whiteboard.task.review" },
  blocked: { tone: "rose", shape: "triangle", labelKey: "whiteboard.task.blocked" },
  done: { tone: "mint", shape: "star", labelKey: "whiteboard.task.done" },
};

export type TaskAction = "claim" | "review" | "done" | "block" | "reopen";

export interface TaskTransition {
  action: TaskAction;
  to: WhiteboardTaskStatus;
}

const TRANSITIONS: Readonly<Record<WhiteboardTaskStatus, readonly TaskTransition[]>> = {
  todo: [
    { action: "claim", to: "in_progress" },
    { action: "block", to: "blocked" },
  ],
  in_progress: [
    { action: "review", to: "review" },
    { action: "done", to: "done" },
    { action: "block", to: "blocked" },
  ],
  review: [
    { action: "done", to: "done" },
    { action: "reopen", to: "in_progress" },
    { action: "block", to: "blocked" },
  ],
  blocked: [{ action: "reopen", to: "todo" }],
  done: [{ action: "reopen", to: "todo" }],
};

export function transitionsFor(status: WhiteboardTaskStatus): readonly TaskTransition[] {
  return TRANSITIONS[status];
}
