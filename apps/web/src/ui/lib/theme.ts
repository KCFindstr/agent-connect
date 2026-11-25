/** Root-attribute appliers for the ambient theme (consumed by `styles/moods.css` + `styles/motion.css`). */

export type LightingMood = "morning" | "afternoon" | "lantern-evening";

export const LIGHTING_MOODS: readonly LightingMood[] = ["morning", "afternoon", "lantern-evening"];

export function applyLightingMood(mood: LightingMood): void {
  document.documentElement.dataset.lightingMood = mood;
}

/** `system` follows the OS; `reduce` / `full` override it in either direction. */
export type MotionPreference = "system" | "reduce" | "full";

export function applyMotionPreference(preference: MotionPreference): void {
  const { dataset } = document.documentElement;
  if (preference === "system") {
    delete dataset.reduceMotion;
  } else {
    dataset.reduceMotion = preference === "reduce" ? "true" : "false";
  }
}
