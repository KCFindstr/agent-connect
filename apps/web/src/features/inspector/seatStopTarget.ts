/**
 * Pure stop-target resolution for a seat (zero React / store imports so stores and UI hooks
 * can both import it without introducing circular module dependencies).
 */
import type { SeatRuntimeSnapshot, ThreadScope } from "@acr/shared-types";

import { isSummaryOperation } from "../../services/companionSnapshot";
import type { Conversation } from "../shared/conversations";
import { approvalWaitsIn, isOpenOperation, operationRunsIn } from "../shared/conversations";

export interface StopTarget {
  /** The thread the turn runs on. Project Talk runs on the lead's thread. */
  threadScope: ThreadScope;
  expectedOperationId: string | null;
  expectedTurnId: string | null;
}

/**
 * Single source of truth for the turn a stop request names, with its thread, operation, and turn. A
 * prompt that is still starting has no turn ID yet, so its operation ID is what keeps a late stop away
 * from the next turn.
 *
 * With a `conversation`, only a turn of that conversation counts. Without one (the seat's own controls),
 * it is the one turn the seat runs, on whichever thread that is. Subagents working in the background are
 * stopped from their own conversation only.
 *
 * Never borrows a subagent approval's turn ID, and never authorizes an untargeted autonomous stop
 * when no managed operation or reliable lead turn ID is available.
 */
export function resolveStopTarget(runtime: SeatRuntimeSnapshot | null, conversation?: Conversation): StopTarget | null {
  if (runtime === null) return null;
  const active = runtime.activeOperation ?? null;
  const op = active !== null && isOpenOperation(active) ? active : null;
  if (op !== null && (!conversation || operationRunsIn(op, conversation))) {
    return {
      threadScope: op.targetThread ?? { kind: "lead" },
      // The daemon does not know the ID made up for a summary view.
      expectedOperationId: isSummaryOperation(op) ? null : op.opId,
      expectedTurnId: op.harnessTurnId ?? null,
    };
  }
  if (conversation?.kind === "child") {
    const child = runtime.subagents.find(({ childId }) => childId === conversation.childId);
    if (child?.lifecycleState !== "running" || !child.nativeThreadId || !child.supportedActions?.includes("cancel")) return null;
    return {
      threadScope: { kind: "child", childId: child.childId, nativeThreadId: child.nativeThreadId },
      expectedOperationId: null,
      expectedTurnId: null,
    };
  }
  // The rest are turns the lead started by itself. They belong to its main chat.
  if (op !== null || conversation?.kind === "pod") return null;
  if (runtime.transport !== "connected" || runtime.binding !== "bound" || runtime.userPaused) return null;
  const approval = runtime.pendingApprovals.find(
    (item) => item.state === "pending" && approvalWaitsIn(item, null, { kind: "seat" }) && (item.turnId?.trim() ?? "") !== "",
  );
  const turnId = runtime.activeAutonomousTurnId?.trim() || approval?.turnId?.trim();
  return turnId ? { threadScope: { kind: "lead" }, expectedOperationId: null, expectedTurnId: turnId } : null;
}

/** True while a seat has a live managed operation or an identifiable active autonomous wake. */
export function isSeatTurnRunning(runtime: SeatRuntimeSnapshot | null): boolean {
  return resolveStopTarget(runtime) !== null;
}

/** Interrupt is offered whenever the transport supports it and a turn may be running. */
export function canInterrupt(
  runtime: SeatRuntimeSnapshot | null,
  interruptTurn: boolean,
  runtimeDetail: "full" | "summary",
  conversation?: Conversation,
): boolean {
  if (!interruptTurn) return false;
  if (resolveStopTarget(runtime, conversation) !== null) return true;
  // Only seat-wide controls can delegate an unknown target to the daemon.
  // A conversation needs evidence that the turn belongs to it.
  return runtimeDetail === "summary" && conversation === undefined;
}
