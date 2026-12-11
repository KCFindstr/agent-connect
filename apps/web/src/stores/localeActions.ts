/**
 * The one locale-change path shared by every language picker (HUD globe, Pocket header, Settings,
 * palette). UI language is persisted per device in `localStorage` (`useLocaleStore`); only the
 * local host desktop app (`transportMode === "tauri"`) also syncs `GuildSettings.locale` so
 * daemon-side agent prompt templates match the host user's language without remote clients ever
 * overwriting the local app's language.
 */
import type { Locale } from "../i18n";
import { useLocaleStore } from "../i18n";
import { useGuildStore } from "./guildStore";

/** Latest locale picked before settings finished hydrating (flushed on hydration, P2 #5). */
let pendingLocale: Locale | null = null;

/** Flush any locale selected before daemon settings hydrated. Returns true when handled. */
export function flushPendingLocale(): boolean {
  const queued = pendingLocale;
  if (queued === null) return false;
  const { transportMode, settings, updateSettings } = useGuildStore.getState();
  if (!settings) return false;
  pendingLocale = null;
  if (transportMode !== "tauri" || settings.locale === queued) return true;
  void updateSettings({ locale: queued });
  return true;
}

/** Switch this device's UI language now; only the local host desktop persists it to Guild settings. */
export function selectLocale(next: Locale): void {
  useLocaleStore.getState().setLocale(next);
  const { transportMode, settings, updateSettings } = useGuildStore.getState();
  if (transportMode === "companion") {
    pendingLocale = null;
    return;
  }
  if (!settings) {
    pendingLocale = next;
    return;
  }
  pendingLocale = null;
  if (transportMode !== "tauri" || settings.locale === next) return;
  void updateSettings({ locale: next });
}
