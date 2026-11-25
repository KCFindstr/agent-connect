import { useCallback, useMemo } from "react";
import { create } from "zustand";

import { translate } from "./translate";
import type { I18nApi, Locale, TranslateFn } from "./types";
import { isLocale } from "./types";

const LOCALE_STORAGE_KEY = "agc.locale";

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

function detectInitialLocale(): Locale {
  const stored = readStoredLocale();
  if (stored) return stored;
  return navigator.language.toLowerCase().startsWith("zh") ? "zh-CN" : "en";
}

function syncDocumentLanguage(locale: Locale): void {
  document.documentElement.lang = locale;
}

interface LocaleStoreState {
  locale: Locale;
  setLocale: (locale: Locale) => void;
}

export const useLocaleStore = create<LocaleStoreState>()((set) => {
  const initial = detectInitialLocale();
  syncDocumentLanguage(initial);
  return {
    locale: initial,
    setLocale: (locale) => {
      persistLocale(locale);
      syncDocumentLanguage(locale);
      set({ locale });
    },
  };
});

/** Non-React accessor bound to the current locale (stores, Pixi scenes, toasts). */
export const translateCurrent: TranslateFn = (key, params) =>
  translate(useLocaleStore.getState().locale, key, params);

/** React hook: `{ locale, setLocale, t }` — re-renders only when the locale changes. */
export function useI18n(): I18nApi {
  const locale = useLocaleStore((state) => state.locale);
  const setLocale = useLocaleStore((state) => state.setLocale);
  const boundT = useCallback<TranslateFn>(
    (key, params) => translate(locale, key, params),
    [locale],
  );
  return useMemo(() => ({ locale, setLocale, t: boundT }), [locale, setLocale, boundT]);
}
