/**
 * The one locale-change path shared by every language picker (HUD globe, Pocket header, Settings,
 * Setup Wizard, palette). UI language is persisted per device in `localStorage` (`useLocaleStore`);
 * the local host desktop app (`transportMode === "tauri"`) syncs `GuildSettings.locale` directly so
 * daemon-side agent prompts match, while remote connections (`transportMode === "companion"`) keep
 * per-device UI locale by default and prompt when the connection can edit host settings.
 */
import type { Locale } from "../i18n";
import { DEFAULT_LOCALE, matchLocale } from "../i18n";
import { useGuildStore } from "./guildStore";
import { flushPendingLocale as flushForHost, selectLocaleForHost, useRemoteLocalePromptStore } from "./localeSync";

export { dismissRemoteLocaleSync, useRemoteLocalePromptStore, type RemoteLocaleSyncPrompt } from "./localeSync";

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

export function flushPendingLocale(): boolean {
  return flushForHost(useGuildStore.getState());
}

export function selectLocale(next: Locale): void {
  selectLocaleForHost(next, useGuildStore.getState());
}
