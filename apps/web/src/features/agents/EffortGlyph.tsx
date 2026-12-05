/** Thinking level as five bars: how many are filled says how much, the colour repeats it. */
import type { ReactElement } from "react";

import type { ToneName } from "../../ui";
import { cx, toneClass } from "../../ui";

const LEVELS: Readonly<Record<string, { bars: number; tone: ToneName }>> = {
  none: { bars: 0, tone: "neutral" },
  minimal: { bars: 1, tone: "sky" },
  low: { bars: 1, tone: "sky" },
  medium: { bars: 2, tone: "mint" },
  high: { bars: 3, tone: "gold" },
  xhigh: { bars: 4, tone: "lavender" },
  max: { bars: 5, tone: "rose" },
  ultra: { bars: 5, tone: "rose" },
};

const BARS = [0, 1, 2, 3, 4] as const;

export function EffortGlyph({ level, size = 14, className }: { level: string; size?: number; className?: string }): ReactElement {
  const { bars, tone } = LEVELS[level.toLowerCase()] ?? { bars: 3, tone: "neutral" };
  return (
    <svg width={size} height={size} viewBox="0 0 20 20" aria-hidden="true" className={cx("flex-none", toneClass(tone), className)}>
      {BARS.map((bar) => (
        <rect
          key={bar}
          x={1 + bar * 3.75}
          y={14 - bar * 3}
          width={2.75}
          height={5 + bar * 3}
          rx={1}
          fill={bar < bars ? "var(--tone)" : "currentColor"}
          opacity={bar < bars ? 1 : 0.25}
        />
      ))}
    </svg>
  );
}
