/** Quest status visuals (tone + shape + label key) and human-facing review/reopen transitions. */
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

/**
 * Only human-owned transitions appear on the Whiteboard UI:
 * - Agents claim `todo` quests and submit `in_progress` quests for review.
 * - Humans review submitted quests (`approve` / `requestChanges`) and reopen `blocked` or `done` quests.
 */
export type TaskAction = "approve" | "requestChanges" | "reopen";

export interface TaskTransition {
  action: TaskAction;
  to: WhiteboardTaskStatus;
}

const HUMAN_TRANSITIONS: Readonly<Record<WhiteboardTaskStatus, readonly TaskTransition[]>> = {
  todo: [],
  in_progress: [],
  review: [
    { action: "approve", to: "done" },
    { action: "requestChanges", to: "in_progress" },
  ],
  blocked: [{ action: "reopen", to: "todo" }],
  done: [{ action: "reopen", to: "todo" }],
};

export function transitionsFor(status: WhiteboardTaskStatus): readonly TaskTransition[] {
  return HUMAN_TRANSITIONS[status];
}
