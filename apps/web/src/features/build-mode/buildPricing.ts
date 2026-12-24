/** Build Mode prices (docs/design/guild-coin-economy.md, Furniture): what a catalog tile shows and whether it can be placed. */
import type { FurnitureOwnership } from "@acr/shared-types";
import { furniturePrice } from "@acr/shared-types";

import { sparesFor } from "../../stores/coinStore";

export type CatalogPrice =
  | { kind: "free" }
  | { kind: "spares"; count: number }
  /** `short` is how many coins are missing (0 when affordable). */
  | { kind: "price"; coins: number; short: number };

/**
 * Price of placing one more copy. Creative Mode and unpriced pieces are free, a spare is free, and
 * otherwise the copy costs its price. `available` is the total plus the Mint tray (a purchase
 * auto-collects the tray when it covers the shortfall).
 */
export function catalogPrice(
  assetId: string,
  furniture: readonly FurnitureOwnership[],
  creative: boolean,
  available: number,
): CatalogPrice {
  const coins = furniturePrice(assetId);
  if (creative || coins <= 0) return { kind: "free" };
  const spares = sparesFor(furniture, assetId);
  if (spares > 0) return { kind: "spares", count: spares };
  return { kind: "price", coins, short: Math.max(0, coins - available) };
}
