/** Pure rules for the list of chains. */
import type { CausalChain, ProjectId } from "@acr/shared-types";

export function isActive(chain: CausalChain): boolean {
  return chain.state === "running" || chain.state === "waiting";
}

function lastMoved(chain: CausalChain): string {
  return chain.lastTurnAt ?? chain.startedAt;
}

/** The loaded page with newer versions from events put in, newest activity first. */
export function mergeChains(page: readonly CausalChain[], live: ReadonlyMap<string, CausalChain>, projectId: ProjectId | null, activeOnly: boolean): CausalChain[] {
  const known = new Map(page.map((chain) => [chain.rootId, chain] as const));
  for (const chain of live.values()) {
    if (projectId === null || chain.projectId === projectId) known.set(chain.rootId, chain);
  }
  return [...known.values()]
    .filter((chain) => !activeOnly || isActive(chain))
    .sort((a, b) => Date.parse(lastMoved(b)) - Date.parse(lastMoved(a)) || a.rootId.localeCompare(b.rootId));
}

const NEAR_MS = 60_000;

/** How to say when a waiting turn starts: nothing, soon, or at a time. */
export function startsWhen(nextStartAt: string | null, now: number): "unknown" | "soon" | "at" {
  if (nextStartAt === null) return "unknown";
  const at = Date.parse(nextStartAt);
  if (Number.isNaN(at)) return "unknown";
  return at - now < NEAR_MS ? "soon" : "at";
}

export const RATE_CHOICES = [1, 2, 5, 10, 20, 30, 60, 120] as const;

/** The offered rates, plus the one in force when it is not among them. */
export function rateChoices(current: number | null): number[] {
  const choices: number[] = [...RATE_CHOICES];
  if (current !== null && !choices.includes(current)) choices.push(current);
  return choices.sort((a, b) => a - b);
}
