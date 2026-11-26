/**
 * The one locale-change path shared by every language picker (HUD globe, Pocket header, Settings,
 * palette). Updates the local device preference immediately, queues pre-hydration picks until
 * settings load, and persists to the daemon where the transport exposes a settings write route.
 */
import type { Locale } from "../i18n";
import { useLocaleStore } from "../i18n";
import type { TransportMode } from "../services";
import { useGuildStore } from "./guildStore";

/** Transports with a settings write route. Companion HTTP has none: writing there only raises an unsupported-action toast. */
const SETTINGS_WRITABLE: ReadonlySet<TransportMode> = new Set<TransportMode>(["tauri", "demo"]);

/** Latest locale picked before settings finished hydrating (flushed on hydration, P2 #5). */
let pendingLocale: Locale | null = null;

/** Flush any locale selected before daemon settings hydrated. Returns true when a pending save was queued. */
export function flushPendingLocale(): boolean {
  const queued = pendingLocale;
  if (queued === null) return false;
  const { transportMode, settings, updateSettings } = useGuildStore.getState();
  if (!settings) return false;
  pendingLocale = null;
  if (!SETTINGS_WRITABLE.has(transportMode) || settings.locale === queued) return true;
  void updateSettings({ locale: queued });
  return true;
}

/** Switch the UI language now, then persist it to the daemon's Guild settings where the transport allows. */
export function selectLocale(next: Locale): void {
  useLocaleStore.getState().setLocale(next);
  const { transportMode, settings, updateSettings } = useGuildStore.getState();
  if (!settings) {
    pendingLocale = next;
    return;
  }
  pendingLocale = null;
  if (!SETTINGS_WRITABLE.has(transportMode) || settings.locale === next) return;
  void updateSettings({ locale: next });
}
