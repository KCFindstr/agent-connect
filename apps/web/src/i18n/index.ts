export { en } from "./en";
export { zhCN } from "./zh-CN";
export { interpolate, translate } from "./translate";
export { translateCurrent, useI18n, useLocaleStore } from "./useI18n";
export { DEFAULT_LOCALE, LOCALE_REGISTRY, SUPPORTED_LOCALES, isLocale, localeDescriptor, matchLocale } from "./types";
export type {
  I18nApi,
  Locale,
  LocaleDescriptor,
  TranslateFn,
  TranslationDictionary,
  TranslationKey,
  TranslationParams,
} from "./types";
