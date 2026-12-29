/** Banked usage-limit resets in the demo: three Codex credits, used one at a time. */
import type { QuotaResetCredit, QuotaResets, UseQuotaResetRequest, UseQuotaResetResult } from "@acr/shared-types";

import { DAY_MS, isoAgo, isoIn, nowIso } from "./constants";

const USE_MS = 600;

function seedCredits(): QuotaResetCredit[] {
  return [2, 9, 26].map((days, index) => ({
    creditId: `reset-demo-${index + 1}`,
    title: "Usage limit reset",
    description: "Restores the usage limit of the current period.",
    resetType: "Full reset",
    grantedAt: isoAgo((30 - days) * DAY_MS),
    expiresAt: isoIn(days * DAY_MS),
  }));
}

export class DemoQuotaResets {
  private credits = seedCredits();
  private readonly outcomes = new Map<string, UseQuotaResetResult["outcome"]>();

  list(): QuotaResets[] {
    return [this.state()];
  }

  /** The same key never uses a second credit. */
  async use(request: UseQuotaResetRequest): Promise<UseQuotaResetResult> {
    await new Promise((resolve) => setTimeout(resolve, USE_MS));
    const known = this.outcomes.get(request.idempotencyKey);
    if (known !== undefined) return { outcome: known, resets: this.state() };
    const index = request.creditId === null ? 0 : this.credits.findIndex((credit) => credit.creditId === request.creditId);
    const outcome: UseQuotaResetResult["outcome"] = this.credits[index] === undefined ? "no_credit" : "reset";
    if (outcome === "reset") this.credits = this.credits.filter((_, position) => position !== index);
    this.outcomes.set(request.idempotencyKey, outcome);
    return { outcome, resets: this.state() };
  }

  private state(): QuotaResets {
    return { harness: "codex", availableCount: this.credits.length, credits: this.credits.map((credit) => ({ ...credit })), usable: true, observedAt: nowIso() };
  }
}
