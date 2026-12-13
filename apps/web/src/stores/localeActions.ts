/**
 * The one locale-change path shared by every language picker (HUD globe, Pocket header, Settings,
 * Setup Wizard, palette). UI language is persisted per device in `localStorage` (`useLocaleStore`);
 * the local host desktop app (`transportMode === "tauri"`) syncs `GuildSettings.locale` directly so
 * daemon-side agent prompts match, while remote connections (`transportMode === "companion"`) keep
 * per-device UI locale by default and prompt when the connection can edit host settings.
 */
import { create } from "zustand";

import type { Locale } from "../i18n";
import { DEFAULT_LOCALE, matchLocale, useLocaleStore } from "../i18n";
import { useGuildStore } from "./guildStore";

export interface RemoteLocaleSyncPrompt {
  next: Locale;
  currentBackend: Locale;
}

interface RemoteLocalePromptState {
  pending: RemoteLocaleSyncPrompt | null;
}

export const useRemoteLocalePromptStore = create<RemoteLocalePromptState>()(() => ({
  pending: null,
}));

export function dismissRemoteLocaleSync(): void {
  if (useRemoteLocalePromptStore.getState().pending !== null) {
    useRemoteLocalePromptStore.setState({ pending: null });
  }
}

export function confirmRemoteLocaleSync(): void {
  const prompt = useRemoteLocalePromptStore.getState().pending;
  useRemoteLocalePromptStore.setState({ pending: null });
  if (prompt === null) return;
  const { settings, capabilities, updateSettings } = useGuildStore.getState();
  if (!settings || !capabilities.settingsEdit) return;
  const backendLocale = matchLocale(settings.locale) ?? DEFAULT_LOCALE;
  if (backendLocale === prompt.next) return;
  void updateSettings({ locale: prompt.next });
}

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

/** Switch this device's UI language now; host desktop syncs automatically, remote prompts before syncing host. */
export function selectLocale(next: Locale): void {
  useLocaleStore.getState().setLocale(next);
  const { transportMode, capabilities, settings, updateSettings } = useGuildStore.getState();
  if (transportMode === "companion") {
    pendingLocale = null;
    if (capabilities.settingsEdit && settings !== null) {
      const backendLocale = matchLocale(settings.locale) ?? DEFAULT_LOCALE;
      if (backendLocale !== next) {
        useRemoteLocalePromptStore.setState({ pending: { next, currentBackend: backendLocale } });
      } else {
        dismissRemoteLocaleSync();
      }
    } else {
      dismissRemoteLocaleSync();
    }
    return;
  }
  dismissRemoteLocaleSync();
  if (!settings) {
    pendingLocale = next;
    return;
  }
  pendingLocale = null;
  if (transportMode !== "tauri" || settings.locale === next) return;
  void updateSettings({ locale: next });
}
