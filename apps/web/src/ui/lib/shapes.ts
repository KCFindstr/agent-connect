/** Geometric glyphs used alongside colour for colour-blind-safe identification. */
export type ShapeKind =
  | "circle"
  | "diamond"
  | "triangle"
  | "square"
  | "hexagon"
  | "pentagon"
  | "star"
  | "shield";

export const SHAPE_KINDS: readonly ShapeKind[] = [
  "circle",
  "diamond",
  "triangle",
  "square",
  "hexagon",
  "pentagon",
  "star",
  "shield",
];

/** Unicode glyph aliases a daemon-assigned `ProjectPod.shapeGlyph` may use. */
const GLYPH_ALIASES: Readonly<Record<string, ShapeKind>> = {
  "●": "circle",
  "◆": "diamond",
  "♦": "diamond",
  "▲": "triangle",
  "■": "square",
  "⬢": "hexagon",
  "⬣": "hexagon",
  "⬟": "pentagon",
  "★": "star",
  "⛊": "shield",
};

function isShapeKind(value: string): value is ShapeKind {
  return (SHAPE_KINDS as readonly string[]).includes(value);
}

export function parseShapeGlyph(value: string): ShapeKind | null {
  const normalized = value.trim().toLowerCase();
  if (isShapeKind(normalized)) return normalized;
  return GLYPH_ALIASES[normalized] ?? null;
}
