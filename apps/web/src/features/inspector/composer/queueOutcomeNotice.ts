import type { CancelQueuedPromptResult, PromptHold, SteerQueuedPromptResult, UpdateQueuedPromptResult } from "@acr/shared-types";

type QueueOutcome = (UpdateQueuedPromptResult | CancelQueuedPromptResult | SteerQueuedPromptResult)["outcome"];

export interface QueueOutcomeContext {
  running?: boolean;
  held?: PromptHold | null;
}

export function queueOutcomeNotice(outcome: QueueOutcome, context?: QueueOutcomeContext) {
  if (outcome !== "requeued") return null;
  if (context?.held === "usage_limit") return "composer.queue.requeuedUsageLimit";
  if (context?.running === false) return "composer.queue.requeuedIdle";
  return "composer.queue.requeued";
}
