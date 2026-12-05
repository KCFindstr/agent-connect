/** Helpers over agents that start each other's turns. */
import type { CausalChain, DaemonEvent, ProjectPod } from "@acr/shared-types";

import type { DaemonClientEvent } from "../../services";

export interface AgentTurnRules {
  agentWakes: boolean;
  /** Null means no limit. */
  agentTurnsPerMinute: number | null;
}

/** Null while the daemon does not report the rules. */
export function agentTurnRules({ agentWakes, agentTurnsPerMinute }: ProjectPod): AgentTurnRules | null {
  return agentWakes !== undefined && agentTurnsPerMinute !== undefined ? { agentWakes, agentTurnsPerMinute } : null;
}

/** The chain an event carries, null for every other event. */
export function chainUpdate(event: DaemonClientEvent): CausalChain | null {
  return event.kind === "causal_chain_updated" ? event.chain : null;
}

export type LongChain = Extract<DaemonEvent, { kind: "causal_chain_long" }>;

export function longChain(event: DaemonClientEvent): LongChain | null {
  return event.kind === "causal_chain_long" ? event : null;
}
