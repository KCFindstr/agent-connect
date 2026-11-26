import type { en } from "./en";

export type TextDirection = "ltr" | "rtl";

interface LocaleDescriptorFields {
  /** BCP 47 tag; also the dictionary key and the `<html lang>` value. */
  readonly code: string;
  /** Endonym shown in pickers regardless of the active UI language (e.g. `English`, `简体中文`). */
  readonly nativeName: string;
  /** Compact badge label (e.g. `EN`, `中文`). */
  readonly shortLabel: string;
  readonly dir: TextDirection;
}

/**
 * Every UI locale, in picker order. Adding a language is additive: append one row here and register
 * its dictionary in `translate.ts` (TypeScript then requires a complete dictionary for the new code).
 */
export const LOCALE_REGISTRY = [
  { code: "en", nativeName: "English", shortLabel: "EN", dir: "ltr" },
  { code: "zh-CN", nativeName: "简体中文", shortLabel: "中文", dir: "ltr" },
] as const satisfies readonly LocaleDescriptorFields[];

/** Supported UI locales (derived from the registry so the two can never drift). */
export type Locale = (typeof LOCALE_REGISTRY)[number]["code"];

export interface LocaleDescriptor extends LocaleDescriptorFields {
  readonly code: Locale;
}

export const SUPPORTED_LOCALES: readonly Locale[] = LOCALE_REGISTRY.map((descriptor) => descriptor.code);

export const DEFAULT_LOCALE: Locale = LOCALE_REGISTRY[0].code;

/**
 * Every translatable key. Derived from the canonical English dictionary so a key
 * is declared once; namespaces: app, common, hud, campus, seat, inspector,
 * approvals, collaborationMode, approvalMode, autonomyMode, whiteboard, build,
 * projectTalk, ledgers, settings, companion, palette, mobile, reward, toast, gauge.
 */
export type TranslationKey = keyof typeof en;

/** A complete locale dictionary: TypeScript rejects missing or unknown keys. */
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
  return typeof value === "string" && (SUPPORTED_LOCALES as readonly string[]).includes(value);
}

/** Registry row for `locale` (native name, short badge label, text direction). */
export function localeDescriptor(locale: Locale): LocaleDescriptor {
  return LOCALE_REGISTRY.find((descriptor) => descriptor.code === locale) ?? LOCALE_REGISTRY[0];
}

/** Best registry match for a BCP 47 tag: the exact code first, then the same primary language subtag. */
export function matchLocale(tag: string): Locale | null {
  const wanted = tag.toLowerCase();
  const primary = wanted.split("-")[0];
  const exact = LOCALE_REGISTRY.find((descriptor) => descriptor.code.toLowerCase() === wanted);
  const sameLanguage = LOCALE_REGISTRY.find((descriptor) => descriptor.code.toLowerCase().split("-")[0] === primary);
  return (exact ?? sameLanguage)?.code ?? null;
}
