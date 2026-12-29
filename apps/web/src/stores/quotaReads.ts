/**
 * Reads a CLI's limits because the user opened something that shows them. This is apart from the
 * daemon's own rechecks: `quota.recheckMinutes` never slows it down, `quota.usageCacheMinutes` does.
 */
import type { HarnessKind } from "@acr/shared-types";
import { useEffect } from "react";

import { getClient } from "./guild/support";
import { useGuildStore } from "./guildStore";

/** The shortest `quota.usageCacheMinutes`: the daemon answers from its last read until then, so asking sooner brings nothing new. */
export const OPENED_QUOTA_READ_MS = 60_000;

let session = -1;
const askedAt = new Map<HarnessKind, number>();

/** New numbers arrive through the ledgers. A failed read leaves the last known ones in place. */
export async function readQuotaForView(harness: HarnessKind, now = Date.now()): Promise<void> {
  const { capabilities, confirmedEpoch, sessionGen } = useGuildStore.getState();
  if (!capabilities.providerUsage || confirmedEpoch === null || harness === "byok") return;
  if (session !== sessionGen) {
    session = sessionGen;
    askedAt.clear();
  }
  if (now - (askedAt.get(harness) ?? -Infinity) < OPENED_QUOTA_READ_MS) return;
  askedAt.set(harness, now);
  try {
    await getClient().readProviderUsage({ harness, refresh: false });
  } catch {
    // The statistics page shows why a read fails; a card that only opened keeps its numbers.
  }
}

/** Asks when the calling view appears. */
export function useQuotaRead(harness: HarnessKind | null): void {
  useEffect(() => {
    if (harness !== null) void readQuotaForView(harness);
  }, [harness]);
}
