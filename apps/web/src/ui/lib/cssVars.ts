import type { CSSProperties } from "react";

export type CssVariableName = `--${string}`;

/** Typed inline-style helper for CSS custom properties (no casts at call sites). */
export function cssVars(
  vars: Readonly<Record<CssVariableName, string | number>>,
  base?: CSSProperties,
): CSSProperties {
  return { ...base, ...vars };
}
