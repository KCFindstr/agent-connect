import type { en } from "./en";

/** Supported UI locales. */
export type Locale = "en" | "zh-CN";

export const SUPPORTED_LOCALES: readonly Locale[] = ["en", "zh-CN"];

/**
 * Every translatable key. Derived from the canonical English dictionary so a key
 * is declared once; namespaces: app, common, hud, campus, seat, inspector,
 * approvals, collaborationMode, approvalMode, autonomyMode, whiteboard, build,
 * projectTalk, ledgers, settings, companion, palette, mobile, reward, toast, gauge.
 */
export type TranslationKey = keyof typeof en;

/** A complete locale dictionary — TypeScript rejects missing or unknown keys. */
export type TranslationDictionary = { readonly [K in TranslationKey]: string };

/** Values substituted into `{token}` placeholders. Numbers are locale-formatted. */
export type TranslationParams = Readonly<Record<string, string | number>>;

export type TranslateFn = (key: TranslationKey, params?: TranslationParams) => string;

export interface I18nApi {
  locale: Locale;
  setLocale: (locale: Locale) => void;
  t: TranslateFn;
}

export function isLocale(value: unknown): value is Locale {
  return value === "en" || value === "zh-CN";
}
