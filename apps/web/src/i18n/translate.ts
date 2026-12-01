import { en } from "./en";
import type { Locale, TranslationDictionary, TranslationKey, TranslationParams } from "./types";
import { zhCN } from "./zh-CN";

const DICTIONARIES: Readonly<Record<Locale, TranslationDictionary>> = {
  en,
  "zh-CN": zhCN,
};

const TOKEN_PATTERN = /\{(\w+)\}/g;

const numberFormatters = new Map<Locale, Intl.NumberFormat>();

function formatNumber(locale: Locale, value: number): string {
  let formatter = numberFormatters.get(locale);
  if (!formatter) {
    formatter = new Intl.NumberFormat(locale);
    numberFormatters.set(locale, formatter);
  }
  return formatter.format(value);
}

/** Replace `{token}` placeholders; unknown tokens are left intact so gaps stay visible. */
export function interpolate(
  locale: Locale,
  template: string,
  params: TranslationParams,
): string {
  return template.replace(TOKEN_PATTERN, (match: string, name: string) => {
    const value = params[name];
    if (value === undefined) return match;
    return typeof value === "number" ? formatNumber(locale, value) : value;
  });
}

/** Pure, non-React translation usable from stores, the 3D campus engine, and tests. */
export function translate(
  locale: Locale,
  key: TranslationKey,
  params?: TranslationParams,
): string {
  const template = DICTIONARIES[locale][key];
  return params ? interpolate(locale, template, params) : template;
}
