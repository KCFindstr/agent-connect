/** Limit resets: one key per confirmed click, and a lost answer is never taken for a refusal. Also pinning, shown at once and taken back on refusal. */
import type { QuotaResets, UseQuotaResetRequest, UseQuotaResetResult, WhiteboardArtifact } from "@acr/shared-types";

import type { DaemonClient, WhiteboardSnapshot } from "../services";
import { DaemonClientError } from "../services";
import { useToastStore } from "../ui";
import { getClient, installClient } from "./guild/support";
import { useGuildStore } from "./guildStore";
import { useQuotaResets } from "./quotaResetStore";

function assert(condition: boolean, message: string): void {
  if (!condition) throw new Error(`quotaResetStore: ${message}`);
}

const left = (availableCount: number): QuotaResets => ({ harness: "codex", availableCount, credits: [], usable: true, observedAt: "2026-12-28T08:00:00.000Z" });

export async function runQuotaResetStoreTests(): Promise<{ passed: number }> {
  let passed = 0;
  let previous: DaemonClient | null = null;
  try {
    previous = getClient();
  } catch {
    previous = null;
  }
  const before = useGuildStore.getState();
  const used: UseQuotaResetRequest[] = [];
  const reads: boolean[] = [];
  let answer: () => Promise<UseQuotaResetResult> = () => Promise.resolve({ outcome: "reset", resets: left(1) });
  let list: () => Promise<QuotaResets[]> = () => Promise.resolve([left(2)]);
  let pinRefused = false;
  const tick = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, 0));
  const openUse = () => useQuotaResets.getState().openUses.codex;
  installClient(
    {
      subscribe: () => () => undefined,
      dispose: () => undefined,
      listQuotaResets: (refresh: boolean) => {
        reads.push(refresh);
        return list();
      },
      consumeQuotaReset: (request: UseQuotaResetRequest) => {
        used.push(request);
        return answer();
      },
      setArtifactPinned: () => (pinRefused ? Promise.reject(new DaemonClientError("POLICY_DENIED", "no")) : Promise.resolve({})),
    } as unknown as DaemonClient,
    () => undefined,
  );
  const set = (state: Partial<ReturnType<typeof useGuildStore.getState>>): void => useGuildStore.setState(state);

  try {
    // 1. Reading: only where offered, once a minute, and the count comes from the CLI.
    set({ capabilities: { ...before.capabilities, quotaResets: false }, confirmedEpoch: 1 as never, sessionGen: 910 });
    await useQuotaResets.getState().loadResets(false, 0);
    assert(reads.length === 0, "a device without the right asks nothing");
    set({ capabilities: { ...before.capabilities, quotaResets: true } });
    await useQuotaResets.getState().loadResets(false, 0);
    await useQuotaResets.getState().loadResets(false, 10);
    assert(reads.join() === "false" && useQuotaResets.getState().byHarness.codex?.availableCount === 2, "one read a minute");
    passed += 1;

    // 2. Each confirmed click has a key of its own, and the new count shows at once.
    const first = await useQuotaResets.getState().applyReset("codex", "credit-1");
    await useQuotaResets.getState().applyReset("codex", null);
    assert("outcome" in first && first.outcome === "reset" && useQuotaResets.getState().byHarness.codex?.availableCount === 1, "the count after using one");
    assert(used.length === 2 && used[0]!.idempotencyKey !== used[1]!.idempotencyKey && used[0]!.creditId === "credit-1", "one key per click");
    passed += 1;

    // 3. A refusal says why. A lost answer is unclear: it is not sent again, only the count is read.
    answer = () => Promise.reject(new DaemonClientError("POLICY_DENIED", "Desktop only"));
    const refused = await useQuotaResets.getState().applyReset("codex", null);
    assert("refused" in refused && refused.refused === "Desktop only", "a refusal is no unclear outcome");
    answer = () => Promise.reject(new TypeError("Load failed"));
    const readsBefore = reads.length;
    list = () => tick().then(() => [left(2)]);
    const lost = await useQuotaResets.getState().applyReset("codex", null);
    assert("outcome" in lost && lost.outcome === "unknown" && used.length === 4, "a lost answer is unclear and never repeated");
    assert(reads.slice(readsBefore).join() === "true", "the CLI is asked for the count instead");
    passed += 1;

    // 4. While that is open no button can use another one. A read that still counts the reset opens them again, under the same key.
    assert(openUse()?.phase === "checking", "every button waits for the read");
    await useQuotaResets.getState().applyReset("codex", null);
    assert(used.length === 4, "nothing is sent before the read");
    await tick();
    await tick();
    assert(openUse()?.phase === "unclear", "the count did not fall, so it may still go through");
    answer = () => Promise.reject(new DaemonClientError("POLICY_DENIED", "Desktop only"));
    await useQuotaResets.getState().applyReset("codex", null);
    assert(openUse()?.phase === "unclear", "a refusal does not settle the attempt before it");
    await useQuotaResets.getState().applyReset("codex", "credit-2");
    assert(used.length === 5, "another reset cannot be used while one is open");
    answer = () => Promise.resolve({ outcome: "already_redeemed", resets: left(1) });
    await useQuotaResets.getState().applyReset("codex", null);
    assert(used[4]!.idempotencyKey === used[3]!.idempotencyKey && used[5]!.idempotencyKey === used[3]!.idempotencyKey, "asking for the same reset again keeps the key");
    assert(openUse() === undefined && useQuotaResets.getState().byHarness.codex?.availableCount === 1, "a clear answer closes it");
    passed += 1;

    // 5. A read that shows the reset gone closes the attempt; one that fails keeps the buttons waiting.
    answer = () => Promise.reject(new TypeError("Load failed"));
    list = () => Promise.reject(new TypeError("Load failed"));
    await useQuotaResets.getState().applyReset("codex", null);
    await tick();
    assert(openUse()?.phase === "checking", "no read, no second try");
    list = () => Promise.resolve([]);
    await useQuotaResets.getState().loadResets(true);
    assert(openUse()?.phase === "checking", "a CLI that could not be read is not one without resets");
    list = () => Promise.resolve([left(0)]);
    await useQuotaResets.getState().loadResets(true);
    assert(openUse() === undefined, "the reset is gone, so it was used");
    passed += 1;

    // 6. A late read never replaces a newer one, the count after a use, or another daemon's list.
    const waiting: ((value: QuotaResets[]) => void)[] = [];
    list = () => new Promise((resolve) => waiting.push(resolve));
    answer = () => Promise.resolve({ outcome: "reset", resets: left(1) });
    const count = (): number | undefined => useQuotaResets.getState().byHarness.codex?.availableCount;
    const older = useQuotaResets.getState().loadResets(true);
    const newer = useQuotaResets.getState().loadResets(true);
    waiting[1]!([left(5)]);
    await newer;
    waiting[0]!([left(9)]);
    await older;
    assert(count() === 5, "the newer read wins");
    const early = useQuotaResets.getState().loadResets(true);
    await useQuotaResets.getState().applyReset("codex", null);
    waiting[2]!([left(5)]);
    await early;
    assert(count() === 1, "a read from before the use is dropped");
    const elsewhere = useQuotaResets.getState().loadResets(true);
    set({ sessionGen: 911 });
    assert(count() === undefined, "leaving the daemon clears its resets");
    waiting[3]!([left(9)]);
    await elsewhere;
    assert(count() === undefined, "its late answer is dropped");
    passed += 1;

    // 7. Pinning shows at once and goes back when refused.
    const artifact = { artifactId: "art-1", projectId: "pod-pin", title: "Notes" } as WhiteboardArtifact;
    const pinned = (): boolean | undefined => useGuildStore.getState().whiteboardsByProject["pod-pin"]?.artifacts[0]?.pinned;
    set({ whiteboardsByProject: { "pod-pin": { artifacts: [artifact] } as unknown as WhiteboardSnapshot } });
    const done = useGuildStore.getState().setArtifactPinned(artifact, false);
    assert(pinned() === false, "unpinned before the daemon answers");
    assert((await done) && pinned() === false, "stays unpinned");
    pinRefused = true;
    const denied = useGuildStore.getState().setArtifactPinned(artifact, true);
    assert(pinned() === true, "pinned before the daemon answers");
    assert(!(await denied) && pinned() === false, "a refusal takes it back");
    assert(useToastStore.getState().toasts.some((toast) => toast.tone === "danger"), "a refusal is shown");
    passed += 1;
  } finally {
    set({ capabilities: before.capabilities, confirmedEpoch: before.confirmedEpoch, sessionGen: before.sessionGen, whiteboardsByProject: before.whiteboardsByProject });
    useQuotaResets.setState({ byHarness: {}, openUses: {} });
    useToastStore.getState().clearToasts();
    if (previous) installClient(previous, () => undefined);
  }
  return { passed };
}
