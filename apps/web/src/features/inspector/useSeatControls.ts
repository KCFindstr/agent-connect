/**
 * Capability-honest seat lifecycle wiring (P0-07) shared by the Inspector top chrome and the Profile
 * tab: nothing is offered that the transport cannot do.
 */
import type { SeatInstance, SeatRuntimeSnapshot } from "@acr/shared-types";

import { useGuildStore } from "../../stores";

/** Interrupt is offered whenever the transport supports it and a turn may be running. */
export function canInterrupt(runtime: SeatRuntimeSnapshot | null, interruptTurn: boolean, runtimeDetail: "full" | "summary"): boolean {
  if (!interruptTurn) return false;
  // A summary runtime cannot see the active operation: let the daemon decide (`interrupted: false`).
  return runtimeDetail === "summary" || runtime?.activeOperation != null;
}

export interface SeatControls {
  /** `capabilities.seatLifecycle`: Sleep / Wake / Pause / autonomy changes are possible. */
  lifecycle: boolean;
  /** `capabilities.interruptTurn`: the transport can interrupt at all. */
  interruptSupported: boolean;
  /** Interrupt is currently offered (`canInterrupt`). */
  interruptible: boolean;
  awake: boolean;
  setAwake: (awake: boolean) => void;
  togglePause: () => void;
  interrupt: () => void;
}

export function useSeatControls(seat: SeatInstance, runtime: SeatRuntimeSnapshot | null): SeatControls {
  const capabilities = useGuildStore((state) => state.capabilities);
  const setSeatAwake = useGuildStore((state) => state.setSeatAwake);
  const toggleSeatPause = useGuildStore((state) => state.toggleSeatPause);
  const interruptSeat = useGuildStore((state) => state.interruptSeat);
  const seatId = seat.seatId;
  return {
    lifecycle: capabilities.seatLifecycle,
    interruptSupported: capabilities.interruptTurn,
    interruptible: canInterrupt(runtime, capabilities.interruptTurn, capabilities.runtimeDetail),
    awake: runtime?.transport === "connected" || runtime?.transport === "starting",
    setAwake: (awake) => void setSeatAwake(seatId, awake),
    togglePause: () => void toggleSeatPause(seatId),
    interrupt: () => void interruptSeat(seatId),
  };
}
