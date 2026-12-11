import { useCallback, useMemo } from "react";
import { create } from "zustand";

import { translate } from "./translate";
import type { I18nApi, Locale, TranslateFn } from "./types";
import { DEFAULT_LOCALE, isLocale, localeDescriptor, matchLocale } from "./types";

const LOCALE_STORAGE_KEY = "acr.locale";

function readStoredLocale(): Locale | null {
  try {
    const stored = window.localStorage.getItem(LOCALE_STORAGE_KEY);
    return isLocale(stored) ? stored : null;
  } catch {
    return null;
  }
}

function persistLocale(locale: Locale): void {
  try {
    window.localStorage.setItem(LOCALE_STORAGE_KEY, locale);
  } catch {
    // Storage may be unavailable (private mode / sandboxed webview); keep in-memory only.
  }
}

function detectBrowserLocale(): Locale {
  if (typeof navigator === "undefined" || !Array.isArray(navigator.languages)) {
    return DEFAULT_LOCALE;
  }
  for (const tag of navigator.languages) {
    const match = matchLocale(tag);
    if (match) return match;
  }
  return DEFAULT_LOCALE;
}

function syncDocumentLanguage(locale: Locale): void {
  if (typeof document === "undefined") return;
  document.documentElement.lang = locale;
  document.documentElement.dir = localeDescriptor(locale).dir;
}

interface LocaleStoreState {
  locale: Locale;
  /**
   * True when the locale was stored on this device or picked by the user; false while it is only a
   * browser-language guess, which the local host desktop may replace with `settings.locale` on first hydration.
   */
  userChosen: boolean;
  setLocale: (locale: Locale) => void;
}

export const useLocaleStore = create<LocaleStoreState>()((set) => {
  const stored = readStoredLocale();
  const initial = stored ?? detectBrowserLocale();
  syncDocumentLanguage(initial);
  return {
    locale: initial,
    userChosen: stored !== null,
    setLocale: (locale) => {
      persistLocale(locale);
      syncDocumentLanguage(locale);
      set({ locale, userChosen: true });
    },
  };
});

/** Non-React accessor bound to the current locale (stores, the 3D campus engine, toasts). */
export const translateCurrent: TranslateFn = (key, params) =>
  translate(useLocaleStore.getState().locale, key, params);

/** React hook: `{ locale, setLocale, t }` (re-renders only when the locale changes). */
export function useI18n(): I18nApi {
  const locale = useLocaleStore((state) => state.locale);
  const setLocale = useLocaleStore((state) => state.setLocale);
  const boundT = useCallback<TranslateFn>(
    (key, params) => translate(locale, key, params),
    [locale],
  );
  return useMemo(() => ({ locale, setLocale, t: boundT }), [locale, setLocale, boundT]);
}
