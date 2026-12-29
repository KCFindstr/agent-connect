/** Banked usage-limit resets. Only the user uses one, and one confirmed click never uses a second. */
import type { HarnessKind, QuotaResets, UseQuotaResetOutcome } from "@acr/shared-types";
import { useEffect } from "react";
import { create } from "zustand";

import { newClientRequestId, toDaemonClientError } from "../services";
import { getClient } from "./guild/support";
import { useGuildStore } from "./guildStore";
import { OPENED_QUOTA_READ_MS } from "./quotaReads";

export type QuotaResetResult = { outcome: UseQuotaResetOutcome } | { refused: string };

/** A use that has not ended clearly. */
export interface OpenResetUse {
  /**
   * `sending`: waiting for the answer. `checking`: the answer was lost or unclear, and the CLI has not been read
   * since. `unclear`: read since, and nothing shows that the reset was used.
   */
  phase: "sending" | "checking" | "unclear";
  creditId: string | null;
  /** Asking for the same reset again sends the same key, so both together use one at most. */
  key: string;
  countBefore: number | null;
}

export interface QuotaResetState {
  /** Only CLIs whose resets could be read have an entry. */
  byHarness: Readonly<Partial<Record<HarnessKind, QuotaResets>>>;
  /** Shared, so every button of a CLI waits while one use is open. */
  openUses: Readonly<Partial<Record<HarnessKind, OpenResetUse>>>;
  /** Asks the daemon, at most once a minute unless `refresh` asks the CLI again. A failed read keeps what is known. */
  loadResets: (refresh?: boolean, now?: number) => Promise<void>;
  /** `creditId: null` lets the CLI pick. */
  applyReset: (harness: HarnessKind, creditId: string | null) => Promise<QuotaResetResult>;
}

/** Codes that say the request was turned down, so nothing was used. Any other failure may have come after. */
const REFUSED: ReadonlySet<string> = new Set(["POLICY_DENIED", "UNAVAILABLE_ON_REMOTE", "INVALID_INPUT", "NOT_FOUND"]);

let askedAt = -Infinity;
let readSeq = 0;
let shownReadSeq = 0;
/** Moves when a use starts and when it ends: a read asked for before that knows an older count. */
let useGen = 0;

const byHarnessOf = (list: readonly QuotaResets[]): QuotaResetState["byHarness"] => Object.fromEntries(list.map((item) => [item.harness, item]));

function without<T>(record: Readonly<Partial<Record<HarnessKind, T>>>, harness: HarnessKind): Partial<Record<HarnessKind, T>> {
  const { [harness]: _removed, ...rest } = record;
  return rest as Partial<Record<HarnessKind, T>>;
}

/** Closes a use whose reset is gone; one that is still there stays open under its key. A CLI that was not read settles nothing. */
function settledUses(uses: QuotaResetState["openUses"], byHarness: QuotaResetState["byHarness"]): QuotaResetState["openUses"] {
  let next = uses;
  for (const [name, use] of Object.entries(uses)) {
    const harness = name as HarnessKind;
    const read = byHarness[harness];
    if (use.phase === "sending" || !read) continue;
    const fewer = use.countBefore !== null && read.availableCount < use.countBefore;
    const unlisted = use.creditId !== null && read.credits.length === read.availableCount && read.credits.every((credit) => credit.creditId !== use.creditId);
    next = fewer || unlisted ? without(next, harness) : { ...next, [harness]: { ...use, phase: "unclear" } };
  }
  return next;
}

/** While a use is open, only the same reset may be asked for again: its key makes sure both use one at most. */
export function canUseReset(open: OpenResetUse | undefined, creditId: string | null): boolean {
  return open === undefined || (open.phase === "unclear" && open.creditId === creditId);
}

export const useQuotaResets = create<QuotaResetState>()((set, get) => ({
  byHarness: {},
  openUses: {},
  loadResets: async (refresh = false, now = Date.now()) => {
    const { capabilities, confirmedEpoch, sessionGen } = useGuildStore.getState();
    if (!capabilities.quotaResets || confirmedEpoch === null) return;
    if (!refresh && now - askedAt < OPENED_QUOTA_READ_MS) return;
    askedAt = now;
    const seq = ++readSeq;
    const gen = useGen;
    try {
      const byHarness = byHarnessOf(await getClient().listQuotaResets(refresh));
      if (sessionGen !== useGuildStore.getState().sessionGen || gen !== useGen || seq < shownReadSeq) return;
      shownReadSeq = seq;
      set((state) => ({ byHarness, openUses: settledUses(state.openUses, byHarness) }));
    } catch {
      // Nothing is shown for a CLI that could not be read.
    }
  },
  applyReset: async (harness, creditId) => {
    const before = get().openUses[harness];
    if (!canUseReset(before, creditId)) return { outcome: "unknown" };
    const { sessionGen } = useGuildStore.getState();
    const use: OpenResetUse = {
      phase: "sending",
      creditId,
      key: before?.key ?? newClientRequestId(),
      countBefore: before ? before.countBefore : (get().byHarness[harness]?.availableCount ?? null),
    };
    set((state) => ({ openUses: { ...state.openUses, [harness]: use } }));
    useGen += 1;
    let result: QuotaResetResult;
    let resets: QuotaResets | null = null;
    try {
      const answer = await getClient().consumeQuotaReset({ harness, creditId, idempotencyKey: use.key });
      result = { outcome: answer.outcome };
      resets = answer.resets;
    } catch (error) {
      const { code, message } = toDaemonClientError(error);
      result = REFUSED.has(code) ? { refused: message } : { outcome: "unknown" };
    }
    if (sessionGen !== useGuildStore.getState().sessionGen) return result;
    useGen += 1;
    set((state) => {
      const byHarness = resets ? { ...state.byHarness, [harness]: resets } : state.byHarness;
      let openUses: QuotaResetState["openUses"] = without(state.openUses, harness);
      // A refusal says nothing about the attempt before it.
      if ("refused" in result && before) openUses = { ...openUses, [harness]: before };
      if ("outcome" in result && result.outcome === "unknown") {
        openUses = { ...openUses, [harness]: { ...use, phase: "checking" } };
        if (resets) openUses = settledUses(openUses, byHarness);
      }
      return { byHarness, openUses };
    });
    if ("outcome" in result && resets === null) void get().loadResets(true);
    return result;
  },
}));

// Another daemon or account scope: its resets are not these.
useGuildStore.subscribe((state, previous) => {
  if (state.sessionGen === previous.sessionGen) return;
  askedAt = -Infinity;
  useGen += 1;
  useQuotaResets.setState({ byHarness: {}, openUses: {} });
});

/** The resets of one CLI, read when the calling view appears. `null` when there are none to use. */
export function useHarnessResets(harness: HarnessKind | null): QuotaResets | null {
  const ready = useGuildStore((state) => state.capabilities.quotaResets && state.confirmedEpoch !== null);
  useEffect(() => {
    if (ready && harness !== null) void useQuotaResets.getState().loadResets();
  }, [ready, harness]);
  const resets = useQuotaResets((state) => (harness === null ? undefined : state.byHarness[harness]));
  return ready && resets && resets.availableCount > 0 ? resets : null;
}
