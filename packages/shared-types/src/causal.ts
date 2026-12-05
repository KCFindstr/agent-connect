import type { MessageMode } from "./whiteboard";
import type { PageRequest } from "./history";
import type {
  ProjectId,
  DeliveryId,
  IsoTimestamp,
  RejectionCode,
  RootCausalId,
  SeatId,
} from "./ids";

export interface CausalBranchContext {
  rootId: RootCausalId;
  parentDeliveryId: DeliveryId | null;
  branchAncestors: SeatId[];
}

export interface CausalChainBudget {
  rootId: RootCausalId;
  wakesUsed: number;
  visitedSeats: SeatId[];
  createdAt: IsoTimestamp;
}

export type WakeDecision =
  | { kind: "allow_wake" }
  | { kind: "degrade_to_passive"; code: RejectionCode; reason: string };

export interface WakeReservation {
  rootId: RootCausalId;
  targetSeatId: SeatId;
  wakeSequence: number;
  coalesceUntil: IsoTimestamp;
}

export interface DebouncePolicy {
  windowSeconds: number;
}

export type InboxKind = MessageMode | "mention" | "answer";

export type InboxState = "pending" | "steered" | "in_next_turn" | "woke" | "read_on_board" | "dropped";

export type ChainWaitReason =
  | "debounce" | "rate" | "busy" | "stopped" | "asleep" | "cli_not_ready" | "cli_limit" | "wakes_off" | "next_turn";

export interface ChainQueueEntry {
  seatId: SeatId;
  items: number;
  reason: ChainWaitReason;
  nextStartAt: IsoTimestamp | null;
}

export interface CausalChain {
  rootId: string;
  projectId: ProjectId;
  startedBy: { kind: "human" | "agent" | "system"; seatId: SeatId | null; deviceLabel: string | null };
  preview: string | null;
  startedAt: IsoTimestamp;
  lastTurnAt: IsoTimestamp | null;
  turns: number;
  seatIds: SeatId[];
  runningSeatIds: SeatId[];
  queue: ChainQueueEntry[];
  state: "running" | "waiting" | "finished" | "stopped";
  stoppedAt: IsoTimestamp | null;
}

export interface ChainQuery extends PageRequest {
  activeOnly: boolean;
  projectId?: ProjectId;
}

export interface StoppedChains {
  stopped: number;
}
