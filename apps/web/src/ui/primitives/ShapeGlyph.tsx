import type { ReactElement } from "react";

import { cx } from "../lib/cx";
import type { ShapeKind } from "../lib/shapes";

interface ShapeGeometry {
  path: string;
  /** Vertical centre for a monogram inside the shape. */
  labelY: number;
  labelSize: number;
}

const SHAPE_GEOMETRY: Readonly<Record<ShapeKind, ShapeGeometry>> = {
  circle: { path: "M2.5 12a9.5 9.5 0 1 0 19 0a9.5 9.5 0 1 0 -19 0Z", labelY: 11.4, labelSize: 11 },
  diamond: { path: "M12 1.8L22.2 12L12 22.2L1.8 12Z", labelY: 11.3, labelSize: 10 },
  triangle: { path: "M12 2.5L22 20.5H2Z", labelY: 13.9, labelSize: 9 },
  square: {
    path: "M6.5 3h11A3.5 3.5 0 0 1 21 6.5v11a3.5 3.5 0 0 1-3.5 3.5h-11A3.5 3.5 0 0 1 3 17.5v-11A3.5 3.5 0 0 1 6.5 3Z",
    labelY: 11.4,
    labelSize: 11,
  },
  hexagon: { path: "M12 1.8L21 7V17L12 22.2L3 17V7Z", labelY: 11.4, labelSize: 11 },
  pentagon: { path: "M12 2L22 9.3L18.2 21H5.8L2 9.3Z", labelY: 12, labelSize: 10 },
  star: {
    path: "M12 2L14.76 8.8L22.08 9.32L16.47 14.05L18.23 21.18L12 17.3L5.77 21.18L7.53 14.05L1.92 9.32L9.24 8.8Z",
    labelY: 12.1,
    labelSize: 7,
  },
  shield: {
    path: "M12 2L20.5 5V11.5C20.5 16.5 16.8 20 12 22.2C7.2 20 3.5 16.5 3.5 11.5V5Z",
    labelY: 10.9,
    labelSize: 10,
  },
};

export interface ShapeGlyphProps {
  shape: ShapeKind;
  size?: number;
  /** Any CSS colour; defaults to the surrounding jewel tone. */
  fill?: string;
  stroke?: string;
  monogram?: string | null;
  /** Accessible name; omit for decorative glyphs. */
  title?: string;
  className?: string;
}

/** Crisp cel-outlined geometric glyph (colour-blind-safe identity marker). */
export function ShapeGlyph({
  shape,
  size = 14,
  fill = "var(--tone, var(--color-gold))",
  stroke = "var(--color-ink)",
  monogram,
  title,
  className,
}: ShapeGlyphProps): ReactElement {
  const geometry = SHAPE_GEOMETRY[shape];
  const labelled = title !== undefined;
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 24 24"
      className={cx("inline-block flex-none", className)}
      role={labelled ? "img" : undefined}
      aria-label={title}
      aria-hidden={labelled ? undefined : true}
      focusable="false"
    >
      <path d={geometry.path} strokeWidth={1.6} strokeLinejoin="round" style={{ fill, stroke }} />
      {monogram ? (
        <text
          x="12"
          y={geometry.labelY}
          textAnchor="middle"
          dominantBaseline="central"
          fontSize={geometry.labelSize}
          fontWeight={800}
          style={{
            fill: "#ffffff",
            stroke: "rgb(74 53 40 / 0.75)",
            strokeWidth: 2,
            paintOrder: "stroke",
            fontFamily: "var(--font-display)",
          }}
        >
          {monogram}
        </text>
      ) : null}
    </svg>
  );
}
