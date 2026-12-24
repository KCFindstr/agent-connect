/** What a planned layout costs against the live coin state, and the redo of an imported layout that must be priced again. */
import type { BuildEditRequest, CampusSnapshot, FurnitureOwnership } from "@acr/shared-types";

import { translateCurrent } from "../../i18n";
import type { GuildStore } from "../../stores";
import { mintPendingAt, useCoinStore, useGuildStore } from "../../stores";
import { pushToast } from "../../ui";
import { layoutPlanCost } from "./roomPresets";

export const NO_FURNITURE: readonly FurnitureOwnership[] = [];

/** Creative Mode as the daemon last confirmed it: prices follow it, never an optimistic toggle. */
export function confirmedCreative(state: Pick<GuildStore, "confirmedSettings" | "settings">): boolean {
  return (state.confirmedSettings ?? state.settings)?.creativeUnlockAll ?? false;
}

/** What a planned layout costs right now and how much the total plus the Mint tray falls short of it. */
export function layoutAffordability(edits: readonly BuildEditRequest[], room: CampusSnapshot): { cost: number; short: number } {
  const { state, clockSkewMs } = useCoinStore.getState();
  const cost = layoutPlanCost(edits, room.objects, state?.furniture ?? NO_FURNITURE, confirmedCreative(useGuildStore.getState()));
  const available = state ? state.balance + mintPendingAt(state.mint, Date.now(), clockSkewMs) : 0;
  return { cost, short: Math.max(0, cost - available) };
}

/**
 * Redo the last undone group. When that is a layout import the daemon refuses at a higher price than was confirmed,
 * the new total is shown for one click to confirm, the same as a fresh import. `confirmed` is the confirmed total and
 * the redo group it is for: a click after another undo or redo moved that group off the top does nothing.
 */
export async function redoWithPriceConfirm(confirmed?: { maxCoins: number; group: readonly BuildEditRequest[] }): Promise<void> {
  const outcome = await useGuildStore.getState().redoBuild(confirmed ? { confirmed } : undefined);
  if (!outcome.priceChanged) return;
  const { edits, room, group } = outcome.priceChanged;
  const next = layoutAffordability(edits, room);
  if (next.short === 0) {
    pushToast({
      tone: "info",
      title: translateCurrent("build.layout.importCost", { coins: next.cost }),
      message: translateCurrent("build.layout.importCostHint"),
      actionLabel: translateCurrent("build.layout.importPay"),
      replaceKey: "layout-import-cost",
      durationMs: 15_000,
      onClick: () => void redoWithPriceConfirm({ maxCoins: next.cost, group }),
    });
  } else {
    pushToast({
      tone: "warning",
      title: translateCurrent("build.layout.importFailed"),
      message: translateCurrent("build.layout.importShort", { coins: next.cost, short: next.short }),
    });
  }
}
