/** Root-attribute appliers for the Guild theme and ambient mood (consumed by `styles/moods.css`, `styles/motion.css`, and `styles/theme-*.css`). */

export type GuildTheme = "modern" | "fantasy" | "cyberpunk";

export const GUILD_THEMES: readonly GuildTheme[] = ["modern", "fantasy", "cyberpunk"];

export const DEFAULT_GUILD_THEME: GuildTheme = "modern";

export function isGuildTheme(value: unknown): value is GuildTheme {
  return typeof value === "string" && (GUILD_THEMES as readonly string[]).includes(value);
}

export interface ThemeMeta {
  themeColor: string;
  colorScheme: "light" | "dark";
}

const THEME_META: Readonly<Record<GuildTheme, Readonly<Record<LightingMood, ThemeMeta>>>> = {
  modern: {
    morning: { themeColor: "#DEE1EF", colorScheme: "light" },
    afternoon: { themeColor: "#E8E0D9", colorScheme: "light" },
    "lantern-evening": { themeColor: "#181A23", colorScheme: "dark" },
  },
  fantasy: {
    morning: { themeColor: "#FAE7C1", colorScheme: "light" },
    afternoon: { themeColor: "#F7CF89", colorScheme: "light" },
    "lantern-evening": { themeColor: "#64423D", colorScheme: "light" },
  },
  cyberpunk: {
    morning: { themeColor: "#0D2741", colorScheme: "dark" },
    afternoon: { themeColor: "#321E2C", colorScheme: "dark" },
    "lantern-evening": { themeColor: "#0A151F", colorScheme: "dark" },
  },
};

export function isLightingMood(value: unknown): value is LightingMood {
  return typeof value === "string" && (LIGHTING_MOODS as readonly string[]).includes(value);
}

export function resolveThemeMeta(theme: GuildTheme, mood: LightingMood): ThemeMeta {
  return THEME_META[theme][mood];
}

/** The page's own background colour once the styles are in, so the browser's bars match the view. */
function pageEdgeColor(): string | null {
  if (typeof getComputedStyle !== "function" || !document.body) return null;
  const color = getComputedStyle(document.body).backgroundColor;
  return color.startsWith("rgb(") ? color : null;
}

function syncThemeMeta(theme: GuildTheme, mood: LightingMood): void {
  if (typeof document === "undefined" || typeof document.querySelector !== "function") return;
  const meta = resolveThemeMeta(theme, mood);
  const themeColor = document.querySelector('meta[name="theme-color"]');
  if (themeColor) themeColor.setAttribute("content", pageEdgeColor() ?? meta.themeColor);
  const colorScheme = document.querySelector('meta[name="color-scheme"]');
  if (colorScheme) colorScheme.setAttribute("content", meta.colorScheme);
}

export function applyGuildTheme(theme: GuildTheme): void {
  if (typeof document === "undefined") return;
  const { dataset } = document.documentElement;
  dataset.guildTheme = theme;
  const mood: LightingMood = isLightingMood(dataset.lightingMood) ? dataset.lightingMood : "morning";
  syncThemeMeta(theme, mood);
}

/** The phone view has a parchment header at its top edge instead of the campus. Returns the undo. */
export function applyPhonePageEdge(): () => void {
  const sync = (): void => {
    const { guildTheme, lightingMood } = document.documentElement.dataset;
    if (isGuildTheme(guildTheme) && isLightingMood(lightingMood)) syncThemeMeta(guildTheme, lightingMood);
  };
  document.body.classList.add("bg-parchment");
  sync();
  return () => {
    document.body.classList.remove("bg-parchment");
    sync();
  };
}

export type ThemePackId = "pack-modern" | "pack-fantasy" | "pack-cyberpunk";

export function packIdForTheme(theme: GuildTheme): ThemePackId {
  switch (theme) {
    case "modern":
      return "pack-modern";
    case "fantasy":
      return "pack-fantasy";
    case "cyberpunk":
      return "pack-cyberpunk";
  }
}

export type LightingMood = "morning" | "afternoon" | "lantern-evening";

export const LIGHTING_MOODS: readonly LightingMood[] = ["morning", "afternoon", "lantern-evening"];

/** The mood for the time of day: by default morning from 6, afternoon from 12, lantern evening from 18. */
export function moodForTime(date: Date = new Date(), starts: readonly number[] = [6, 12, 18]): LightingMood {
  const hour = date.getHours();
  const [morning = 6, afternoon = 12, evening = 18] = [...starts].sort((a, b) => a - b);
  return hour >= morning && hour < afternoon ? "morning" : hour >= afternoon && hour < evening ? "afternoon" : "lantern-evening";
}

/** Let the interface ease into the next mood over a few seconds (an automatic change, not a click). */
export function fadeIntoNextMood(): void {
  if (typeof document === "undefined") return;
  const root = document.documentElement;
  root.classList.add("pcr-mood-fade");
  window.setTimeout(() => root.classList.remove("pcr-mood-fade"), 5_500);
}

export function applyLightingMood(mood: LightingMood): void {
  if (typeof document === "undefined") return;
  const { dataset } = document.documentElement;
  dataset.lightingMood = mood;
  const theme: GuildTheme = isGuildTheme(dataset.guildTheme) ? dataset.guildTheme : DEFAULT_GUILD_THEME;
  syncThemeMeta(theme, mood);
}

/** `system` follows the OS; `reduce` / `full` override it in either direction. */
export type MotionPreference = "system" | "reduce" | "full";

export function applyMotionPreference(preference: MotionPreference): void {
  if (typeof document === "undefined") return;
  const { dataset } = document.documentElement;
  if (preference === "system") {
    delete dataset.reduceMotion;
  } else {
    dataset.reduceMotion = preference === "reduce" ? "true" : "false";
  }
}

/** GPU budget tier: `high` (60 FPS, 2x DPR, full glass), `balanced` (default), `eco` (low GPU, no blur). */
export type GraphicsQuality = "high" | "balanced" | "eco";

export const GRAPHICS_QUALITIES: readonly GraphicsQuality[] = ["high", "balanced", "eco"];

export const DEFAULT_GRAPHICS_QUALITY: GraphicsQuality = "balanced";

export function isGraphicsQuality(value: unknown): value is GraphicsQuality {
  return typeof value === "string" && (GRAPHICS_QUALITIES as readonly string[]).includes(value);
}

export function applyGraphicsQuality(quality: GraphicsQuality): void {
  if (typeof document === "undefined") return;
  document.documentElement.dataset.graphicsQuality = quality;
}
