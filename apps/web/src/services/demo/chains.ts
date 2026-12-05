import type { CausalChain, ChainQuery, HistoryPage, ProjectId } from "@acr/shared-types";

import { translate, useLocaleStore } from "../../i18n";
import { DaemonClientError } from "../errors";
import type { ClientEventEmitter } from "../emitter";
import { POD_CORE, SEAT_CLAUDE, SEAT_GEMINI, SEAT_GPT, nowIso } from "./constants";
import type { DemoWorld } from "./world";

export function createDemoChains(world: DemoWorld, emitter: ClientEventEmitter) {
  const now = Date.now();
  const iso = (offset: number) => new Date(now + offset).toISOString();
  const chains: CausalChain[] = [
    {
      rootId: "demo-chain-running", projectId: POD_CORE,
      startedBy: { kind: "human", seatId: null, deviceLabel: null },
      preview: "", startedAt: iso(-120_000), lastTurnAt: iso(-12_000),
      turns: 12, seatIds: [SEAT_CLAUDE, SEAT_GEMINI, SEAT_GPT], runningSeatIds: [SEAT_GEMINI],
      queue: [{ seatId: SEAT_GPT, items: 2, reason: "rate", nextStartAt: iso(6000) }],
      state: "running", stoppedAt: null,
    },
    {
      rootId: "demo-chain-finished", projectId: POD_CORE,
      startedBy: { kind: "human", seatId: null, deviceLabel: "Desktop" },
      preview: "", startedAt: iso(-600_000), lastTurnAt: iso(-420_000),
      turns: 4, seatIds: [SEAT_GPT, SEAT_CLAUDE], runningSeatIds: [], queue: [],
      state: "finished", stoppedAt: null,
    },
  ];
  const PREVIEW_KEYS = { "demo-chain-running": "demo.chain.running", "demo-chain-finished": "demo.chain.finished" } as const;
  // Seeded previews follow the app's language at read time, like the rest of the demo.
  const localized = (chain: CausalChain): CausalChain => {
    const key = PREVIEW_KEYS[chain.rootId as keyof typeof PREVIEW_KEYS];
    return key ? { ...chain, preview: translate(useLocaleStore.getState().locale, key) } : chain;
  };
  const active = (chain: CausalChain) => chain.state === "running" || chain.state === "waiting";
  function stop(chain: CausalChain): CausalChain {
    if (chain.state !== "stopped") {
      chain.state = "stopped";
      chain.stoppedAt = nowIso();
      chain.queue = chain.queue.map((entry) => ({ ...entry, reason: "next_turn", nextStartAt: null }));
      emitter.emit({ kind: "causal_chain_updated", daemonEpoch: world.snapshot.daemonEpoch, chain: localized(structuredClone(chain)) });
    }
    return chain;
  }
  return {
    list(query: ChainQuery): HistoryPage<CausalChain> {
      const items = chains.filter((chain) =>
        (!query.projectId || chain.projectId === query.projectId) && (!query.activeOnly || active(chain)));
      const cursorIndex = query.cursor === undefined ? -1 : items.findIndex((chain) => chain.rootId === query.cursor);
      if (query.cursor !== undefined && cursorIndex < 0) throw new DaemonClientError("INVALID_INPUT", "Invalid causal chain cursor");
      const limit = Math.max(1, Math.min(200, query.limit ?? 50));
      const page = items.slice(cursorIndex + 1, cursorIndex + 1 + limit);
      return { items: page.map(localized), nextCursor: items.length > cursorIndex + 1 + limit ? page.at(-1)?.rootId ?? null : null };
    },
    stopOne(rootId: string): CausalChain {
      const chain = chains.find((item) => item.rootId === rootId);
      if (!chain) throw new DaemonClientError("NOT_FOUND", "Causal chain not found");
      return localized(stop(chain));
    },
    stopAll(projectId: ProjectId | null) {
      const targets = chains.filter((chain) => (projectId === null || chain.projectId === projectId) && active(chain));
      for (const chain of targets) stop(chain);
      return { stopped: targets.length };
    },
  };
}
