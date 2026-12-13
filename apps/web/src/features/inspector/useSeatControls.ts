/**
 * Capability-honest seat lifecycle wiring (P0-07) shared by the Inspector top chrome and the Profile
 * tab: nothing is offered that the transport cannot do.
 */
import type { SeatInstance, SeatRuntimeSnapshot, SubagentSummary } from "@acr/shared-types";

import { useGuildStore } from "../../stores";

/** Interrupt is offered whenever the transport supports it and a turn may be running. */
export function canInterrupt(runtime: SeatRuntimeSnapshot | null, interruptTurn: boolean, runtimeDetail: "full" | "summary"): boolean {
  if (!interruptTurn) return false;
  // A summary runtime cannot see the active operation: let the daemon decide (`interrupted: false`).
  const op = runtime?.activeOperation ?? null;
  const active =
    op !== null && (op.state === "dispatching" || op.state === "accepted" || op.state === "cancelling");
  return runtimeDetail === "summary" || active;
}

export interface SeatControls {
  /** `capabilities.seatLifecycle`: Sleep / Wake / autonomy changes are possible. */
  lifecycle: boolean;
  /** `capabilities.interruptTurn`: the transport can interrupt at all. */
  interruptSupported: boolean;
  /** Interrupt is currently offered (`canInterrupt`). */
  interruptible: boolean;
  awake: boolean;
  setAwake: (awake: boolean) => void;
  interrupt: () => void;
}

export function useSeatControls(seat: SeatInstance, runtime: SeatRuntimeSnapshot | null, child?: SubagentSummary | null): SeatControls {
  const capabilities = useGuildStore((state) => state.capabilities);
  const setSeatAwake = useGuildStore((state) => state.setSeatAwake);
  const interruptSeat = useGuildStore((state) => state.interruptSeat);
  const seatId = seat.seatId;
  return {
    lifecycle: capabilities.seatLifecycle,
    interruptSupported: capabilities.interruptTurn,
    interruptible: child ? capabilities.interruptTurn && !!child.nativeThreadId && !!child.supportedActions?.includes("cancel") : canInterrupt(runtime, capabilities.interruptTurn, capabilities.runtimeDetail),
    // The desktop daemon reports the explicit sleep setting; other transports only show whether she is running.
    awake: seat.userAsleep === undefined ? runtime?.transport === "connected" || runtime?.transport === "starting" : !seat.userAsleep,
    setAwake: (awake) => void setSeatAwake(seatId, awake),
    interrupt: () => void interruptSeat(seatId, child),
  };
}
