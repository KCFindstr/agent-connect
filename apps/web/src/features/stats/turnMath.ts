/** Turn history: the groups a turn's state falls into, and the numbers above the list. */
import type { HistoryPrincipal, OperationState, TurnStats } from "@acr/shared-types";

import type { TranslateFn } from "../../i18n";
import type { JewelTone, ShapeKind } from "../../ui";

export const TURN_OUTCOMES = ["any", "done", "problem", "stopped", "open"] as const;
export type TurnOutcome = (typeof TURN_OUTCOMES)[number];

const STATES: Readonly<Record<Exclude<TurnOutcome, "any">, readonly OperationState[]>> = {
  done: ["completed"],
  problem: ["failed", "indeterminate"],
  stopped: ["interrupted"],
  open: ["queued", "dispatching", "accepted", "cancelling"],
};

export function statesOf(outcome: TurnOutcome): OperationState[] | undefined {
  return outcome === "any" ? undefined : [...STATES[outcome]];
}

export function outcomeOf(state: OperationState): Exclude<TurnOutcome, "any"> {
  if (state === "completed") return "done";
  if (state === "failed" || state === "indeterminate") return "problem";
  return state === "interrupted" ? "stopped" : "open";
}

export const OUTCOME_VISUALS: Readonly<Record<Exclude<TurnOutcome, "any">, { tone: JewelTone; shape: ShapeKind }>> = {
  done: { tone: "mint", shape: "circle" },
  problem: { tone: "rose", shape: "triangle" },
  stopped: { tone: "lavender", shape: "square" },
  open: { tone: "sky", shape: "diamond" },
};

export interface TurnSummary {
  turns: number;
  byOutcome: Record<Exclude<TurnOutcome, "any">, number>;
  toolCalls: number;
  /** Most used first. */
  tools: Array<{ name: string; count: number }>;
  approvals: number;
  refused: number;
}

const sum = (values: Iterable<number | undefined>): number => [...values].reduce<number>((total, value) => total + (value ?? 0), 0);

export function summarizeTurns(stats: TurnStats): TurnSummary {
  const byOutcome = { done: 0, problem: 0, stopped: 0, open: 0 };
  for (const [state, count] of Object.entries(stats.countsByState) as Array<[OperationState, number]>) byOutcome[outcomeOf(state)] += count;
  const tools = Object.entries(stats.toolTotals)
    .map(([name, count]) => ({ name, count }))
    .sort((a, b) => b.count - a.count || a.name.localeCompare(b.name));
  return {
    turns: sum(Object.values(byOutcome)),
    byOutcome,
    toolCalls: sum(tools.map(({ count }) => count)) + stats.otherToolCalls,
    tools,
    approvals: sum(Object.values(stats.approvalsByRisk)),
    refused: (stats.approvalsByDecision["reject_once"] ?? 0) + (stats.approvalsByDecision["reject_always"] ?? 0),
  };
}

export function principalName(t: TranslateFn, principal: HistoryPrincipal | null, nameOf: (seatId: string) => string): string {
  if (principal === null) return t("history.by.unknown");
  if (principal.kind === "desktop") return t("history.by.you");
  if (principal.kind === "agent") return nameOf(principal.seatId);
  return principal.deviceLabel ? t("history.by.device", { device: principal.deviceLabel }) : t("history.by.someDevice");
}
