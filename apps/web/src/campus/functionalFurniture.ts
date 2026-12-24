/**
 * Decor that does something when clicked outside Build Mode: each piece opens the part of the app
 * it stands for (the app wires each action in `features/actions/furnitureActions.ts`). The Coin Mint
 * (collect) and the arcade (larger view, best scores) are handled by the campus itself.
 */
export type FurnitureActionId = "harnesses" | "companion" | "careers" | "activity" | "appearance" | "lighting" | "quotas";

export const FURNITURE_ACTION_BY_ASSET: Readonly<Record<string, FurnitureActionId>> = {
  prop_server_rack: "harnesses",
  prop_portal_arch: "companion",
  prop_trophy_case: "careers",
  prop_bulletin_kiosk: "activity",
  prop_vinyl_deck: "appearance",
  prop_lantern: "lighting",
  prop_coffee_bar: "quotas",
};

export function furnitureActionFor(assetId: string | null | undefined): FurnitureActionId | null {
  return assetId ? (FURNITURE_ACTION_BY_ASSET[assetId] ?? null) : null;
}
