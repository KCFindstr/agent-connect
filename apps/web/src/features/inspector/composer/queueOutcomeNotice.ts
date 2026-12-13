import type { CancelQueuedPromptResult, SteerQueuedPromptResult, UpdateQueuedPromptResult } from "@acr/shared-types";

type QueueOutcome = (UpdateQueuedPromptResult | CancelQueuedPromptResult | SteerQueuedPromptResult)["outcome"];

export function queueOutcomeNotice(outcome: QueueOutcome) {
  if (outcome === "requeued") return "composer.queue.requeued";
  return null;
}
