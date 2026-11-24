import type { IsoTimestamp, ProjectId, RejectionCode, RootCausalId, SeatId } from "./ids";

export interface CausalChainBudget {
  rootId: RootCausalId;
  maxWakes: number;
  wakesUsed: number;
  visitedSeats: SeatId[];
  createdAt: IsoTimestamp;
}

export type WakeDecision =
  | { kind: "allow_wake" }
  | { kind: "degrade_to_passive"; code: RejectionCode; reason: string };

export interface DebouncePolicy {
  windowSeconds: number;
}

export interface PodBudgetConfig {
  projectId: ProjectId;
  maxTurnsPerHour: number | null;
  maxTokensPerHour: number | null;
  maxSpendUsdPerDay: number | null;
}

export interface PodBudgetSnapshot {
  projectId: ProjectId;
  turnsLastHour: number;
  tokensLastHour: number;
  spendUsdToday: number;
  pausedByBudget: boolean;
  config: PodBudgetConfig;
}
