// Connection hydration can run before any UI action or hook has bound the global store.
import { create } from "zustand";

import type { Locale } from "../i18n";
import { DEFAULT_LOCALE, matchLocale, useLocaleStore } from "../i18n";
import type { GuildStore } from "./guild/types";

type LocaleHost = Pick<GuildStore, "transportMode" | "capabilities" | "settings" | "updateSettings">;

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

/** Latest locale picked before settings finished hydrating (flushed on hydration, P2 #5). */
let pendingLocale: Locale | null = null;

/** Flush any locale selected before daemon settings hydrated. Returns true when handled. */
export function flushPendingLocale(state: LocaleHost): boolean {
  const queued = pendingLocale;
  if (queued === null) return false;
  const { transportMode, settings, updateSettings } = state;
  if (!settings) return false;
  pendingLocale = null;
  if (transportMode !== "tauri" || settings.locale === queued) return true;
  void updateSettings({ locale: queued });
  return true;
}

/** Switch this device's UI language now; host desktop syncs automatically, remote prompts before syncing host. */
export function selectLocaleForHost(next: Locale, state: LocaleHost): void {
  useLocaleStore.getState().setLocale(next);
  const { transportMode, capabilities, settings, updateSettings } = state;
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
