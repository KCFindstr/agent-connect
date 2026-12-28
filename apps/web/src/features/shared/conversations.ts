/**
 * One seat runs several conversations: its main chat, each subagent's thread, and the Project Talk it
 * coordinates. These rules say which of them a turn or a request belongs to, so the running state, the
 * approvals, and the stop button of a conversation always agree. No React or store imports.
 */
import type { ApprovalRecord, DispatchTarget, OperationRecord } from "@acr/shared-types";

export type Conversation =
  | { kind: "seat" }
  | { kind: "child"; childId: string }
  | { kind: "pod"; projectId: string };

type Operation = Pick<OperationRecord, "kind" | "state" | "targetThread">;

export function conversationForTarget(target: DispatchTarget): Conversation {
  switch (target.kind) {
    case "seat":
      return { kind: "seat" };
    case "project_talk":
      return { kind: "pod", projectId: target.projectId };
    case "subagent_direct":
    case "subagent_steer_via_lead":
      return { kind: "child", childId: target.childId };
  }
}

export function isOpenOperation(op: Pick<OperationRecord, "state">): boolean {
  return op.state === "dispatching" || op.state === "accepted" || op.state === "cancelling";
}

/** True when the turn writes into this conversation. A message passed on by the lead is the lead's own turn. */
export function operationRunsIn(op: Operation, conversation: Conversation): boolean {
  if (op.targetThread?.kind === "child") {
    return conversation.kind === "child" && conversation.childId === op.targetThread.childId;
  }
  if (op.kind === "subagent_direct_turn") return false;
  return conversation.kind === (op.kind === "project_talk" ? "pod" : "seat");
}

/** True when the conversation itself waits for this request (not a subagent it started). */
export function approvalWaitsIn(approval: Pick<ApprovalRecord, "childId">, activeOperation: Operation | null, conversation: Conversation): boolean {
  const childId = approval.childId ?? null;
  if (childId !== null || conversation.kind === "child") return conversation.kind === "child" && conversation.childId === childId;
  const inProjectTalk = activeOperation !== null && isOpenOperation(activeOperation) && activeOperation.kind === "project_talk";
  return inProjectTalk === (conversation.kind === "pod");
}
