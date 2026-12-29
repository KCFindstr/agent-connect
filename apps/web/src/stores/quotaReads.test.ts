/** Limits read because a view was opened: one per CLI and minute, and the newest number wins in settings. */
import type { AccountQuotaRecord, HarnessHealth, HarnessKind } from "@acr/shared-types";

import { currentQuotaWindows } from "../features/harness/harnessModel";
import type { DaemonClient } from "../services";
import { getClient, installClient } from "./guild/support";
import { useGuildStore } from "./guildStore";
import { OPENED_QUOTA_READ_MS, readQuotaForView } from "./quotaReads";

function assert(condition: boolean, message: string): void {
  if (!condition) throw new Error(`quotaReads: ${message}`);
}

export async function runQuotaReadsTests(): Promise<{ passed: number }> {
  let passed = 0;
  let previous: DaemonClient | null = null;
  try {
    previous = getClient();
  } catch {
    previous = null;
  }
  const before = useGuildStore.getState();
  const asked: { harness: HarnessKind; refresh: boolean }[] = [];
  let fail = false;
  installClient(
    {
      subscribe: () => () => undefined,
      dispose: () => undefined,
      readProviderUsage: (query: { harness: HarnessKind; refresh: boolean }) => {
        asked.push(query);
        return fail ? Promise.reject(new Error("offline")) : Promise.resolve({});
      },
    } as unknown as DaemonClient,
    () => undefined,
  );
  const set = (state: Partial<ReturnType<typeof useGuildStore.getState>>): void => useGuildStore.setState(state);

  try {
    // 1. Opening asks once per CLI and minute, and never forces past the daemon's own limit.
    set({ capabilities: { ...before.capabilities, providerUsage: true }, confirmedEpoch: 1 as never, sessionGen: 900 });
    await readQuotaForView("codex", 0);
    await readQuotaForView("codex", OPENED_QUOTA_READ_MS - 1);
    await readQuotaForView("claude_code", 1);
    assert(asked.map(({ harness }) => harness).join() === "codex,claude_code", "one read per CLI within the minute");
    assert(asked.every(({ refresh }) => !refresh), "opening a view is not a forced refresh");
    await readQuotaForView("codex", OPENED_QUOTA_READ_MS);
    assert(asked.length === 3, "asks again after the minute");
    passed += 1;

    // 2. A failed read is quiet and still counts, so a hover cannot hammer a CLI.
    fail = true;
    await readQuotaForView("acp", 5);
    await readQuotaForView("acp", 10);
    assert(asked.filter(({ harness }) => harness === "acp").length === 1, "a failed read also waits");
    fail = false;
    passed += 1;

    // 3. Another connection starts over; no permission, no connection or no CLI asks nothing.
    set({ sessionGen: 901 });
    await readQuotaForView("codex", OPENED_QUOTA_READ_MS + 1);
    assert(asked.length === 5, "another connection asks again");
    await readQuotaForView("byok", 0);
    set({ confirmedEpoch: null });
    await readQuotaForView("grok", 0);
    set({ confirmedEpoch: 1 as never, capabilities: { ...before.capabilities, providerUsage: false } });
    await readQuotaForView("grok", 0);
    assert(asked.length === 5, "nothing to ask");
    passed += 1;
  } finally {
    set({ capabilities: before.capabilities, confirmedEpoch: before.confirmedEpoch, sessionGen: before.sessionGen });
    if (previous) installClient(previous, () => undefined);
  }

  // 4. Settings show readings newer than the check, matched by window and scope.
  {
    const health = {
      harness: "codex",
      checkedAt: "2026-12-27T10:00:00.000Z",
      quota: [
        { label: "primary", usedPercent: 10, windowMinutes: 300, resetsAt: null },
        { label: "secondary", usedPercent: 20, windowMinutes: 10_080, resetsAt: "2026-12-30T00:00:00.000Z" },
      ],
    } as unknown as HarnessHealth;
    const record = (provider: string, limitBucket: string, utilization: number | null, observedAt: string): AccountQuotaRecord =>
      ({ provider, accountId: "local", limitBucket, utilization, observedAt, resetsAt: null }) as AccountQuotaRecord;
    const later = "2026-12-27T10:05:00.000Z";
    const shown = currentQuotaWindows(health, [
      record("openai-codex", "codex:five_hour", 0.5, later),
      record("openai-codex", "codex:seven_day", 0.9, "2026-12-27T09:00:00.000Z"),
      record("openai-codex", "codex_mini:five_hour", 0.7, later),
      record("anthropic", "five_hour", 0.8, later),
    ]);
    assert(shown[0]?.usedPercent === 50, "the newer reading replaces the check's");
    assert(shown[1]?.usedPercent === 20 && shown[1].resetsAt === "2026-12-30T00:00:00.000Z", "an older reading does not");
    assert(currentQuotaWindows(health, [record("openai-codex", "codex:five_hour", null, later)])[0]?.usedPercent === 10, "a reading without a number is left out");
    passed += 1;
  }
  return { passed };
}
