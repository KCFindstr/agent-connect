/** Entry points that start founding a Project Pod by laying a Project Carpet in Build Mode. */
import type { AxialRotation } from "@acr/shared-types";

import type { TranslationKey } from "../../i18n";
import { useUiStore } from "../../stores";

/** Enter Build Mode holding a Project Carpet; placing it on free floor opens Project Setup. */
export function beginProjectCarpetPlacement(): void {
  const ui = useUiStore.getState();
  ui.setBuildMode(true);
  ui.setBuildDraft({ assetId: "rug_pod", stationKind: "rug_pod", rot: 0, movingObjectId: null });
}

/** Short compass label for an axial facing (`0=SE, 1=SW, 2=NW, 3=NE`). */
export function facingLabelKey(rot: AxialRotation): TranslationKey {
  return `build.facing.${rot}`;
}

/** Spoken compass name for an axial facing (screen readers). */
export function facingNameKey(rot: AxialRotation): TranslationKey {
  return `build.facingName.${rot}`;
}
