/**
 * Pure-SVG single-series activity sparkline: 2px line, ~10% area wash, hairline baseline, and a
 * crosshair that snaps to the nearest bucket (pointer or ←/→ keys) with a text-token tooltip.
 */
import type { KeyboardEvent, PointerEvent, ReactElement } from "react";
import { useRef, useState } from "react";

import type { ActivityBucket } from "./usageMath";

const WIDTH = 320;
const HEIGHT = 72;
const PAD_TOP = 6;

export interface UsageSparklineProps {
  buckets: readonly ActivityBucket[];
  /** Accessible summary (e.g. "Tokens over the last 10 minutes"). */
  label: string;
  formatValue: (tokens: number) => string;
  formatTime: (epochMs: number) => string;
}

export function UsageSparkline({ buckets, label, formatValue, formatTime }: UsageSparklineProps): ReactElement {
  const frameRef = useRef<HTMLDivElement>(null);
  const [active, setActive] = useState<number | null>(null);
  const max = Math.max(1, ...buckets.map((bucket) => bucket.tokens));
  const step = buckets.length > 1 ? WIDTH / (buckets.length - 1) : WIDTH;
  const points = buckets.map((bucket, index) => ({ x: index * step, y: PAD_TOP + (1 - bucket.tokens / max) * (HEIGHT - PAD_TOP - 2) }));
  const line = points.map((point, index) => `${index === 0 ? "M" : "L"}${point.x.toFixed(1)},${point.y.toFixed(1)}`).join(" ");
  const area = points.length > 0 ? `${line} L${WIDTH},${HEIGHT} L0,${HEIGHT} Z` : "";
  const activeBucket = active !== null ? buckets[active] : undefined;
  const activePoint = active !== null ? points[active] : undefined;

  const onPointerMove = (event: PointerEvent<HTMLDivElement>): void => {
    const rect = frameRef.current?.getBoundingClientRect();
    if (!rect || rect.width === 0 || buckets.length === 0) return;
    const ratio = Math.min(Math.max((event.clientX - rect.left) / rect.width, 0), 1);
    setActive(Math.round(ratio * (buckets.length - 1)));
  };

  const onKeyDown = (event: KeyboardEvent<HTMLDivElement>): void => {
    const delta = event.key === "ArrowRight" ? 1 : event.key === "ArrowLeft" ? -1 : 0;
    if (delta === 0 || buckets.length === 0) return;
    event.preventDefault();
    setActive((current) => Math.min(Math.max((current ?? buckets.length - 1) + delta, 0), buckets.length - 1));
  };

  return (
    <div
      ref={frameRef}
      role="img"
      tabIndex={0}
      aria-label={label}
      onPointerMove={onPointerMove}
      onPointerLeave={() => setActive(null)}
      onFocus={() => setActive(buckets.length - 1)}
      onBlur={() => setActive(null)}
      onKeyDown={onKeyDown}
      className="relative h-[72px] w-full cursor-crosshair rounded-lg outline-none focus-visible:ring-[3px] focus-visible:ring-sky/40"
    >
      <svg viewBox={`0 0 ${WIDTH} ${HEIGHT}`} preserveAspectRatio="none" className="absolute inset-0 size-full overflow-visible" aria-hidden="true">
        <line x1={0} x2={WIDTH} y1={HEIGHT - 0.5} y2={HEIGHT - 0.5} stroke="var(--color-gold)" strokeOpacity={0.45} strokeWidth={1} vectorEffect="non-scaling-stroke" />
        <path d={area} fill="var(--color-sky)" fillOpacity={0.1} />
        <path d={line} fill="none" stroke="var(--color-sky-deep)" strokeWidth={2} strokeLinejoin="round" strokeLinecap="round" vectorEffect="non-scaling-stroke" />
        {activePoint ? (
          <line x1={activePoint.x} x2={activePoint.x} y1={0} y2={HEIGHT} stroke="var(--color-ink-muted)" strokeWidth={1} vectorEffect="non-scaling-stroke" />
        ) : null}
      </svg>
      {activePoint && activeBucket ? (
        <>
          <span
            className="pointer-events-none absolute size-2.5 -translate-x-1/2 -translate-y-1/2 rounded-full border-2 border-parchment-elevated bg-sky-deep"
            style={{ left: `${(activePoint.x / WIDTH) * 100}%`, top: `${(activePoint.y / HEIGHT) * 100}%` }}
          />
          <span
            role="status"
            className="pointer-events-none absolute -top-9 z-10 -translate-x-1/2 rounded-lg border-2 border-gold/70 bg-parchment-elevated px-2 py-0.5 text-[11.5px] whitespace-nowrap text-ink shadow-md"
            style={{ left: `${Math.min(Math.max((activePoint.x / WIDTH) * 100, 12), 88)}%` }}
          >
            <span className="font-extrabold">{formatValue(activeBucket.tokens)}</span>
            <span className="text-ink-muted"> · {formatTime(activeBucket.end)}</span>
          </span>
        </>
      ) : null}
    </div>
  );
}
