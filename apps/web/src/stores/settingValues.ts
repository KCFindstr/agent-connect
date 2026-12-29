/** Checks and tidies setting values against their spec; the daemon checks again on save. */
import type { SettingSpec, SettingValue } from "@acr/shared-types";

/** Rounds away binary noise such as 0.30000000000000004 after stepping. */
function tidy(value: number): number {
  return Number(value.toFixed(6));
}

export function clampSettingNumber(spec: Pick<SettingSpec, "min" | "max" | "step">, value: number): number {
  const whole = spec.step === undefined || Number.isInteger(spec.step) ? Math.round(value) : value;
  return tidy(Math.min(spec.max ?? Number.POSITIVE_INFINITY, Math.max(spec.min ?? Number.NEGATIVE_INFINITY, whole)));
}

/** One click up or down lands on the next round number: 45 of 0 to 300 goes to 50 or 40, 3 of 1 to 9 to 4 or 2. */
export function stepSettingNumber(spec: Pick<SettingSpec, "min" | "max" | "step">, value: number, direction: 1 | -1): number {
  const span = (spec.max ?? value) - (spec.min ?? 0);
  const round = Math.max(spec.step ?? 1, span > 0 ? 10 ** Math.floor(Math.log10(span / 24)) : 1);
  // The small margin keeps 0.3 / 0.1 from counting as less than 3.
  const passed = direction > 0 ? Math.floor(value / round + 1e-9) : Math.ceil(value / round - 1e-9);
  return clampSettingNumber(spec, (passed + direction) * round);
}

/** The value as this spec allows it, or `undefined` when it does not fit at all. */
export function normalizeSettingValue(spec: SettingSpec, value: unknown): SettingValue | undefined {
  if (value === null) return spec.nullable ? null : undefined;
  switch (spec.kind) {
    case "switch":
      return typeof value === "boolean" ? value : undefined;
    case "number":
      return typeof value === "number" && Number.isFinite(value) ? clampSettingNumber(spec, value) : undefined;
    case "numbers": {
      const wanted = Array.isArray(spec.default) ? spec.default.length : 0;
      if (!Array.isArray(value) || value.length !== wanted || !value.every((item): item is number => typeof item === "number" && Number.isFinite(item))) return undefined;
      // Steps run in one direction, such as amber at 30% and red at 10%, so a swapped pair is put in order.
      const direction = Array.isArray(spec.default) && Number(spec.default[0]) > Number(spec.default.at(-1)) ? -1 : 1;
      return value.map((item) => clampSettingNumber(spec, item)).sort((a, b) => (a - b) * direction);
    }
    case "choice":
      return typeof value === "string" && (spec.choices ?? []).includes(value) ? value : undefined;
    case "list":
      return Array.isArray(value) && value.every((item): item is string => typeof item === "string") ? [...value] : undefined;
    default:
      return typeof value === "string" ? value : undefined;
  }
}

export function sameSettingValue(a: SettingValue | undefined, b: SettingValue | undefined): boolean {
  if (Array.isArray(a) && Array.isArray(b)) return a.length === b.length && a.every((item, index) => item === b[index]);
  return a === b;
}
