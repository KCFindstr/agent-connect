/**
 * 3D campus colour palette resolved from the Phase A PCR design tokens (`index.css @theme`), so the
 * canvas and DOM share one source of truth. Literal values are only a fallback for environments
 * where the stylesheet is not mounted yet.
 */

export interface CampusPalette {
  ink: number;
  inkSoft: number;
  parchment: number;
  parchmentElevated: number;
  vellum: number;
  goldHi: number;
  gold: number;
  goldDeep: number;
  oakLight: number;
  oak: number;
  oakDeep: number;
  sky: number;
  skyHi: number;
  rose: number;
  roseDeep: number;
  mint: number;
  mintDeep: number;
  amber: number;
  amberHi: number;
  lavender: number;
  dusk: number;
  highlight: number;
}

type PaletteKey = keyof CampusPalette;

const TOKENS: Readonly<Record<PaletteKey, readonly [cssVar: string, fallback: number]>> = {
  ink: ["--color-ink", 0x4a3528],
  inkSoft: ["--color-ink-soft", 0x6e523f],
  parchment: ["--color-parchment", 0xfff4de],
  parchmentElevated: ["--color-parchment-elevated", 0xfff9ee],
  vellum: ["--color-vellum", 0xf5e6c8],
  goldHi: ["--color-gold-hi", 0xe2b76b],
  gold: ["--color-gold", 0xc99342],
  goldDeep: ["--color-gold-deep", 0xa67228],
  oakLight: ["--color-oak-light", 0xa6754b],
  oak: ["--color-oak", 0x8b5e3c],
  oakDeep: ["--color-oak-deep", 0x6b4428],
  sky: ["--color-sky", 0x4da8f0],
  skyHi: ["--color-sky-hi", 0x7ec4fa],
  rose: ["--color-rose", 0xf06e9c],
  roseDeep: ["--color-rose-deep", 0xc74775],
  mint: ["--color-mint", 0x45c48a],
  mintDeep: ["--color-mint-deep", 0x289664],
  amber: ["--color-amber", 0xf5a623],
  amberHi: ["--color-amber-hi", 0xffd066],
  lavender: ["--color-lavender", 0x8b74f5],
  dusk: ["--color-dusk", 0x3a2a32],
  highlight: ["--pcr-campus-highlight", 0xd98218],
};

const HEX_PATTERN = /^#([0-9a-f]{3}|[0-9a-f]{6})$/i;

/** Parse `#rgb` / `#rrggbb` into a 24-bit number; `null` for anything else. */
export function parseHexColor(value: string): number | null {
  const trimmed = value.trim();
  const match = HEX_PATTERN.exec(trimmed);
  const hex = match?.[1];
  if (!hex) return null;
  const full = hex.length === 3 ? Array.from(hex, (c) => c + c).join("") : hex;
  return Number.parseInt(full, 16);
}

export function resolveCampusPalette(): CampusPalette {
  const style =
    typeof document === "undefined" ? null : getComputedStyle(document.documentElement);
  const entries = (Object.keys(TOKENS) as PaletteKey[]).map((key) => {
    const [cssVar, fallback] = TOKENS[key];
    const resolved = style ? parseHexColor(style.getPropertyValue(cssVar)) : null;
    return [key, resolved ?? fallback] as const;
  });
  return Object.fromEntries(entries) as Record<PaletteKey, number>;
}

/** Linear blend of two 24-bit colours (`t = 0` → `a`). */
export function mixColor(a: number, b: number, t: number): number {
  const k = Math.min(1, Math.max(0, t));
  const ch = (shift: number): number => {
    const ca = (a >> shift) & 0xff;
    const cb = (b >> shift) & 0xff;
    return Math.round(ca + (cb - ca) * k) << shift;
  };
  return ch(16) | ch(8) | ch(0);
}

/** True when two resolved palettes carry identical 24-bit colour values. */
export function palettesEqual(a: CampusPalette, b: CampusPalette): boolean {
  for (const key of Object.keys(TOKENS) as PaletteKey[]) {
    if (a[key] !== b[key]) return false;
  }
  return true;
}

/** `#rrggbb` string for canvas-2D / CSS consumers. */
export function toCssHex(color: number): string {
  return `#${(color & 0xffffff).toString(16).padStart(6, "0")}`;
}
