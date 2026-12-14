/** Thinking level glyphs: stepped bars for standard tiers, bespoke icons for `ultra` and `persistent`. */
import type { ReactElement } from "react";
import { useId } from "react";

import type { ToneName } from "../../ui";
import { cx, toneClass } from "../../ui";

export type EffortTierVariant = "ultra" | "persistent";

export function effortTierVariant(level: string | null | undefined): EffortTierVariant | null {
  if (!level) return null;
  const normalized = level.toLowerCase();
  if (normalized === "ultra") return "ultra";
  if (normalized === "persistent") return "persistent";
  return null;
}

const LEVELS: Readonly<Record<string, { bars: number; tone: ToneName }>> = {
  none: { bars: 0, tone: "neutral" },
  minimal: { bars: 1, tone: "sky" },
  low: { bars: 1, tone: "sky" },
  medium: { bars: 2, tone: "mint" },
  high: { bars: 3, tone: "gold" },
  xhigh: { bars: 4, tone: "lavender" },
  max: { bars: 5, tone: "rose" },
};

const BARS = [0, 1, 2, 3, 4] as const;

export function EffortGlyph({
  level,
  size = 14,
  inverted = false,
  className,
}: {
  level: string;
  size?: number;
  /** Light-on-vivid treatment when rendered inside a selected `ultra` / `persistent` pill. */
  inverted?: boolean;
  className?: string;
}): ReactElement {
  const uid = useId();
  const variant = effortTierVariant(level);

  if (variant === "ultra") {
    const gradId = `effort-ultra-${uid}`;
    return (
      <svg
        width={size}
        height={size}
        viewBox="0 0 20 20"
        aria-hidden="true"
        className={cx("flex-none pcr-effort-ultra-glyph", className)}
      >
        <defs>
          <linearGradient id={gradId} x1="2" y1="2" x2="18" y2="18" gradientUnits="userSpaceOnUse">
            {inverted ? (
              <>
                <stop offset="0%" stopColor="#fff7ed" />
                <stop offset="55%" stopColor="#fde047" />
                <stop offset="100%" stopColor="#fb923c" />
              </>
            ) : (
              <>
                <stop offset="0%" stopColor="#f97316" />
                <stop offset="52%" stopColor="#e11d48" />
                <stop offset="100%" stopColor="#9333ea" />
              </>
            )}
          </linearGradient>
        </defs>
        <path
          d="M10 1.4 12.25 7.75 18.6 10 12.25 12.25 10 18.6 7.75 12.25 1.4 10 7.75 7.75Z"
          fill={`url(#${gradId})`}
        />
        <circle cx="10" cy="10" r="2.05" fill={inverted ? "#ffffff" : "#fff7ed"} opacity="0.92" />
        <path
          d="M15.8 2.4 16.35 3.95 17.9 4.5 16.35 5.05 15.8 6.6 15.25 5.05 13.7 4.5 15.25 3.95Z"
          fill={inverted ? "#fef08a" : "#f59e0b"}
        />
      </svg>
    );
  }

  if (variant === "persistent") {
    const loopId = `effort-persistent-loop-${uid}`;
    const starId = `effort-persistent-star-${uid}`;
    return (
      <svg
        width={size}
        height={size}
        viewBox="0 0 20 20"
        aria-hidden="true"
        className={cx("flex-none pcr-effort-persistent-glyph", className)}
      >
        <defs>
          <linearGradient id={loopId} x1="1" y1="5" x2="19" y2="15" gradientUnits="userSpaceOnUse">
            {inverted ? (
              <>
                <stop offset="0%" stopColor="#a5f3fc" />
                <stop offset="35%" stopColor="#ffffff" />
                <stop offset="70%" stopColor="#f5d0fe" />
                <stop offset="100%" stopColor="#fde68a" />
              </>
            ) : (
              <>
                <stop offset="0%" stopColor="#06b6d4" />
                <stop offset="36%" stopColor="#6366f1" />
                <stop offset="70%" stopColor="#d946ef" />
                <stop offset="100%" stopColor="#f59e0b" />
              </>
            )}
          </linearGradient>
          <linearGradient id={starId} x1="10" y1="1" x2="10" y2="9" gradientUnits="userSpaceOnUse">
            <stop offset="0%" stopColor={inverted ? "#ffffff" : "#f59e0b"} />
            <stop offset="100%" stopColor={inverted ? "#a5f3fc" : "#ec4899"} />
          </linearGradient>
        </defs>
        <path
          d="M6.1 6.7c-2.25 0-3.85 1.45-3.85 3.45s1.6 3.45 3.85 3.45c1.75 0 2.8-1.05 3.9-3.45 1.1-2.4 2.15-3.45 3.9-3.45 2.25 0 3.85 1.45 3.85 3.45s-1.6 3.45-3.85 3.45c-1.75 0-2.8-1.05-3.9-3.45C8.9 7.75 7.85 6.7 6.1 6.7Z"
          fill="none"
          stroke={`url(#${loopId})`}
          strokeWidth="2.15"
          strokeLinecap="round"
          strokeLinejoin="round"
        />
        <path
          d="M10 1.2 10.75 3.35 12.9 4.1 10.75 4.85 10 7 9.25 4.85 7.1 4.1 9.25 3.35Z"
          fill={`url(#${starId})`}
          className="pcr-effort-persistent-star"
        />
        <circle cx="10" cy="16.8" r="1.15" fill={inverted ? "#fde68a" : "#8b5cf6"} opacity="0.9" />
      </svg>
    );
  }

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
