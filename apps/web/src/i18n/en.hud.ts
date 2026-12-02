/**
 * Self-contained English strings for Wave 3 HUD features (Zen Mode, Activity slot, Minimap drag).
 * Spread into `en` by the coordinator; `ZH_CN_HUD` mirrors every key and placeholder.
 */
export const EN_HUD = {
  "hud.zen.enter": "Zen Mode (H)",
  "hud.zen.exit": "Exit Zen (H)",
  "hud.zen.exitShort": "Exit Zen",
  "hud.zen.exitLabel": "Exit Zen Mode (H or Esc)",
  "hud.zen.toolbar": "Zen Mode controls",
  "hud.zen.pendingApprovals": "{count} pending",
  "hud.zen.pendingApprovalsLabel": "{count} awaiting approval · exit Zen Mode and review",
  "hud.activity": "Activity feed",
  "hud.minimap.dragLabel": "Campus minimap · click or drag to pan the camera",
  "hud.minimap.hide": "Hide minimap",
  "hud.rail.views": "Guild views",
  "hud.rail.canvas": "Canvas controls",
  "hud.rail.system": "System",
} as const satisfies Readonly<Record<string, string>>;

export type HudTranslationKey = keyof typeof EN_HUD;
