/**
 * Pure stop-target resolution for a lead seat (zero React / store imports so stores and UI hooks
 * can both import it without introducing circular module dependencies).
 */
import type { SeatRuntimeSnapshot } from "@acr/shared-types";

import { isSummaryOperation } from "../../services/companionSnapshot";

export type LeadStopTarget =
  | { kind: "operation"; expectedOperationId: string | null; expectedTurnId: string | null }
  | { kind: "autonomous"; expectedOperationId: null; expectedTurnId: string };

/**
 * Single source of truth for whether a lead seat has a stoppable turn in full runtime mode and
 * which operation and turn must be bound onto the stop request. A prompt that is still starting has
 * no turn ID yet, so its operation ID is what keeps a late stop away from the next turn.
 * Never borrows a subagent approval's turn ID, and never authorizes an untargeted autonomous stop
 * when no managed operation or reliable lead turn ID is available.
 */
export function resolveLeadStopTarget(runtime: SeatRuntimeSnapshot | null): LeadStopTarget | null {
  if (runtime === null) return null;
  const op = runtime.activeOperation ?? null;
  if (op !== null && (op.state === "dispatching" || op.state === "accepted" || op.state === "cancelling")) {
    return {
      kind: "operation",
      // The daemon does not know the ID made up for a summary view.
      expectedOperationId: isSummaryOperation(op) ? null : op.opId,
      expectedTurnId: op.harnessTurnId ?? null,
    };
  }
  if (runtime.transport !== "connected" || runtime.binding !== "bound" || runtime.userPaused) {
    return null;
  }
  const autonomousId = runtime.activeAutonomousTurnId?.trim() ?? "";
  if (autonomousId !== "") {
    return { kind: "autonomous", expectedOperationId: null, expectedTurnId: autonomousId };
  }
  for (const approval of runtime.pendingApprovals) {
    if (approval.childId === null && approval.state === "pending") {
      const approvalTurnId = approval.turnId?.trim() ?? "";
      if (approvalTurnId !== "") {
        return { kind: "autonomous", expectedOperationId: null, expectedTurnId: approvalTurnId };
      }
    }
  }
  return null;
}

/** True while a seat has a live managed operation or an identifiable active autonomous wake. */
export function isSeatTurnRunning(runtime: SeatRuntimeSnapshot | null): boolean {
  return resolveLeadStopTarget(runtime) !== null;
}

/** Interrupt is offered whenever the transport supports it and a turn may be running. */
export function canInterrupt(
  runtime: SeatRuntimeSnapshot | null,
  interruptTurn: boolean,
  runtimeDetail: "full" | "summary",
): boolean {
  if (!interruptTurn) return false;
  // A summary runtime cannot see the active operation: let the daemon decide (`interrupted: false`).
  return runtimeDetail === "summary" || resolveLeadStopTarget(runtime) !== null;
}
