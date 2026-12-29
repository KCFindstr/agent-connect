import { furnitureActionFor, type FurnitureActionId } from "../../campus/functionalFurniture";
import { translateCurrent } from "../../i18n";
import { cliSettingsTab, useUiStore } from "../../stores";
import { LIGHTING_MOODS, pushToast } from "../../ui";

/** What clicking functional decor opens (see `campus/functionalFurniture.ts`). */
export function runFurnitureAction(action: FurnitureActionId): void {
  const ui = useUiStore.getState();
  switch (action) {
    case "harnesses":
      ui.setSettingsOpen(true, cliSettingsTab(null));
      return;
    case "companion":
    case "appearance":
      ui.setSettingsOpen(true, action);
      return;
    case "careers":
    case "quotas":
      ui.setStatsOpen(true, action);
      return;
    case "activity":
      ui.openActivity();
      return;
    case "lighting": {
      const next = LIGHTING_MOODS[(LIGHTING_MOODS.indexOf(ui.lightingMood) + 1) % LIGHTING_MOODS.length] ?? "morning";
      ui.setLightingMood(next);
      pushToast({
        tone: "info",
        title: translateCurrent("campus.furnitureAction.lightingToast", { mood: translateCurrent(`settings.lightingMood.${next}`) }),
        replaceKey: "furniture-lighting",
        durationMs: 1800,
      });
      return;
    }
  }
}

/** Runs the decor piece's action; `false` when the asset has none. */
export function runFurnitureActionFor(assetId: string): boolean {
  const action = furnitureActionFor(assetId);
  if (!action) return false;
  runFurnitureAction(action);
  return true;
}
