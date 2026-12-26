/**
 * Pure stop-target resolution for a lead seat (zero React / store imports so stores and UI hooks
 * can both import it without introducing circular module dependencies).
 */
import type { SeatRuntimeSnapshot } from "@acr/shared-types";

export type LeadStopTarget =
  | { kind: "operation"; expectedTurnId: string | null }
  | { kind: "autonomous"; expectedTurnId: string };

/**
 * Single source of truth for whether a lead seat has a stoppable turn in full runtime mode and
 * which `expectedTurnId` must be bound onto the stop request.
 * Never borrows a subagent approval's turn ID, and never authorizes an untargeted autonomous stop
 * when no managed operation or reliable lead turn ID is available.
 */
export function resolveLeadStopTarget(runtime: SeatRuntimeSnapshot | null): LeadStopTarget | null {
  if (runtime === null) return null;
  const op = runtime.activeOperation ?? null;
  if (op !== null && (op.state === "dispatching" || op.state === "accepted" || op.state === "cancelling")) {
    return { kind: "operation", expectedTurnId: op.harnessTurnId ?? null };
  }
  if (runtime.transport !== "connected" || runtime.binding !== "bound" || runtime.userPaused) {
    return null;
  }
  const autonomousId = runtime.activeAutonomousTurnId?.trim() ?? "";
  if (autonomousId !== "") {
    return { kind: "autonomous", expectedTurnId: autonomousId };
  }
  for (const approval of runtime.pendingApprovals) {
    if (approval.childId === null && approval.state === "pending") {
      const approvalTurnId = approval.turnId?.trim() ?? "";
      if (approvalTurnId !== "") {
        return { kind: "autonomous", expectedTurnId: approvalTurnId };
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
