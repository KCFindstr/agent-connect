/**
 * Capability-honest seat lifecycle wiring (P0-07) shared by the Inspector top chrome and the Profile
 * tab: nothing is offered that the transport cannot do.
 */
import type { SeatInstance, SeatRuntimeSnapshot } from "@acr/shared-types";

import { useGuildStore } from "../../stores";
import type { Conversation } from "../shared/conversations";
import { canInterrupt } from "./seatStopTarget";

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

/** Interrupt acts on `conversation` only; without one, on the turn the seat runs in any conversation. */
export function useSeatControls(seat: SeatInstance, runtime: SeatRuntimeSnapshot | null, conversation?: Conversation): SeatControls {
  const capabilities = useGuildStore((state) => state.capabilities);
  const setSeatAwake = useGuildStore((state) => state.setSeatAwake);
  const interruptSeat = useGuildStore((state) => state.interruptSeat);
  const seatId = seat.seatId;
  return {
    lifecycle: capabilities.seatLifecycle,
    interruptSupported: capabilities.interruptTurn,
    interruptible: canInterrupt(runtime, capabilities.interruptTurn, capabilities.runtimeDetail, conversation),
    // The desktop daemon reports the explicit sleep setting; other transports only show whether she is running.
    awake: seat.userAsleep === undefined ? runtime?.transport === "connected" || runtime?.transport === "starting" : !seat.userAsleep,
    setAwake: (awake) => void setSeatAwake(seatId, awake),
    interrupt: () => void interruptSeat(seatId, conversation),
  };
}
