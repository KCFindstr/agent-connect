/** Turns a setting's key, value and limits into words. */
import type { SettingSpec, SettingValue } from "@acr/shared-types";

import type { TranslateFn, TranslationKey } from "../../i18n";
import { en } from "../../i18n";
import { SETTING_NONES, SETTING_UNITS } from "./settingsLayout";

export function knownKey(key: string): TranslationKey | null {
  return Object.prototype.hasOwnProperty.call(en, key) ? (key as TranslationKey) : null;
}

/** The row's words, or the bare key for a setting this version has no name for. */
export function settingLabel(t: TranslateFn, key: string): string {
  const known = knownKey(`setting.${key}`);
  return known === null ? key : t(known);
}

export function settingHint(t: TranslateFn, key: string): string | null {
  const known = knownKey(`setting.${key}.hint`);
  return known === null ? null : t(known);
}

export function noneText(t: TranslateFn, key: string): string {
  return t(`setting.none.${SETTING_NONES[key] ?? "empty"}`);
}

export function choiceText(t: TranslateFn, key: string, choice: string): string {
  if (key === "seat.approvalMode") {
    const mode = knownKey(`approvalMode.${choice}`);
    if (mode !== null) return t(mode);
  }
  const known = knownKey(`setting.${key}.${choice}`);
  return known === null ? choice : t(known);
}

/** A value as it reads inside a sentence, such as “General setting · Every hour”. */
export function valueText(t: TranslateFn, key: string, value: SettingValue | undefined): string {
  if (value === undefined || value === null) return noneText(t, key);
  if (typeof value === "boolean") return t(value ? "setting.on" : "setting.off");
  if (typeof value === "string") return choiceText(t, key, value);
  if (typeof value === "number") return withUnit(t, key, value);
  return value.join(", ");
}

export function unitText(t: TranslateFn, key: string): string | null {
  const unit = SETTING_UNITS[key];
  return unit === undefined ? null : t(`setting.unit.${unit}`);
}

function withUnit(t: TranslateFn, key: string, value: number): string {
  if (SETTING_UNITS[key] === "percent") return t("common.percent", { value });
  const unit = unitText(t, key);
  return unit === null ? String(value) : `${value} ${unit}`;
}

/** What may be typed: “30 to 600”, and what an empty field means where that is allowed. */
export function rangeText(t: TranslateFn, spec: SettingSpec, locale: string): string | null {
  if (spec.kind !== "number" || spec.min === undefined || spec.max === undefined) return null;
  const format = new Intl.NumberFormat(locale, { maximumFractionDigits: 3, useGrouping: spec.max >= 10_000 && !spec.key.includes("port") });
  const range = t("setting.range", { min: format.format(spec.min), max: format.format(spec.max) });
  return spec.nullable ? t("setting.range.empty", { range, none: noneText(t, spec.key) }) : range;
}
