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
  /** Optional Y-axis peak readout label (e.g. "Peak: 37.2K"). */
  formatPeak?: (tokens: number) => string;
}

export function UsageSparkline({ buckets, label, formatValue, formatTime, formatPeak }: UsageSparklineProps): ReactElement {
  const frameRef = useRef<HTMLDivElement>(null);
  const [active, setActive] = useState<number | null>(null);
  const sanitized = buckets.map((bucket) =>
    Number.isFinite(bucket.tokens) && bucket.tokens >= 0 ? bucket.tokens : null,
  );
  const validValues = sanitized.filter((value): value is number => value !== null);
  const peak = validValues.length > 0 ? Math.max(...validValues) : 0;
  const max = Math.max(1, peak);
  const singlePoint = buckets.length === 1;
  const step = buckets.length > 1 ? WIDTH / (buckets.length - 1) : 0;
  const points = sanitized.map((tokens, index) =>
    tokens === null
      ? null
      : {
          x: singlePoint ? WIDTH / 2 : index * step,
          y: peak === 0 ? HEIGHT - 2 : PAD_TOP + (1 - tokens / max) * (HEIGHT - PAD_TOP - 2),
          tokens,
        },
  );

  // Split valid points into contiguous runs so invalid buckets render as gaps instead of NaN paths.
  const runs: Array<Array<{ x: number; y: number; tokens: number }>> = [];
  for (const point of points) {
    if (point) {
      const current = runs[runs.length - 1];
      if (current) current.push(point);
      else runs.push([point]);
    } else if (runs[runs.length - 1]?.length) {
      runs.push([]);
    }
  }
  const validRuns = runs.filter((run) => run.length > 0);
  const linePaths = validRuns
    .filter((run) => run.length >= 2)
    .map((run) => run.map((pt, idx) => `${idx === 0 ? "M" : "L"}${pt.x.toFixed(1)},${pt.y.toFixed(1)}`).join(" "));
  const areaPaths = validRuns
    .filter((run) => run.length >= 2)
    .map((run) => {
      const first = run[0];
      const last = run[run.length - 1];
      if (!first || !last) return "";
      const path = run.map((pt, idx) => `${idx === 0 ? "M" : "L"}${pt.x.toFixed(1)},${pt.y.toFixed(1)}`).join(" ");
      return `${path} L${last.x.toFixed(1)},${HEIGHT} L${first.x.toFixed(1)},${HEIGHT} Z`;
    })
    .filter(Boolean);
  const isolatedDots = validRuns.filter((run) => run.length === 1).map((run) => run[0]!);

  const activeBucket = active !== null ? buckets[active] : undefined;
  const activePoint = active !== null ? points[active] ?? undefined : undefined;
  const firstBucket = buckets[0];
  const lastBucket = buckets[buckets.length - 1];
  const midTime =
    firstBucket && lastBucket && buckets.length >= 3 && Number.isFinite(firstBucket.start) && Number.isFinite(lastBucket.end)
      ? Math.round((firstBucket.start + lastBucket.end) / 2)
      : null;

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

  const statusText = activeBucket
    ? activePoint
      ? `${formatValue(activePoint.tokens)} · ${formatTime(activeBucket.end)}`
      : `- · ${formatTime(activeBucket.end)}`
    : "";

  return (
    <div className="flex flex-col">
      {buckets.length === 0 ? (
        <div role="img" aria-label={label} className="relative h-[72px] w-full rounded-lg">
          <svg viewBox={`0 0 ${WIDTH} ${HEIGHT}`} preserveAspectRatio="none" className="absolute inset-0 size-full" aria-hidden="true">
            <line x1={0} x2={WIDTH} y1={HEIGHT - 0.5} y2={HEIGHT - 0.5} stroke="var(--color-gold)" strokeOpacity={0.45} strokeWidth={1} vectorEffect="non-scaling-stroke" />
          </svg>
        </div>
      ) : (
        <>
          {peak > 0 ? (
            <div className="mb-1 flex items-center justify-between text-[10.5px] font-bold tabular-nums text-ink-muted" aria-hidden="true">
              <span>{formatPeak ? formatPeak(peak) : formatValue(peak)}</span>
            </div>
          ) : null}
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
              {peak > 0 ? (
                <line x1={0} x2={WIDTH} y1={PAD_TOP} y2={PAD_TOP} stroke="var(--color-gold)" strokeOpacity={0.25} strokeDasharray="3 3" strokeWidth={1} vectorEffect="non-scaling-stroke" />
              ) : null}
              <line x1={0} x2={WIDTH} y1={HEIGHT - 0.5} y2={HEIGHT - 0.5} stroke="var(--color-gold)" strokeOpacity={0.45} strokeWidth={1} vectorEffect="non-scaling-stroke" />
              {areaPaths.map((d, idx) => (
                <path key={`a-${idx}`} d={d} fill="var(--color-sky)" fillOpacity={0.1} />
              ))}
              {linePaths.map((d, idx) => (
                <path key={`l-${idx}`} d={d} fill="none" stroke="var(--color-sky-deep)" strokeWidth={2} strokeLinejoin="round" strokeLinecap="round" vectorEffect="non-scaling-stroke" />
              ))}
              {activePoint ? (
                <line x1={activePoint.x} x2={activePoint.x} y1={0} y2={HEIGHT} stroke="var(--color-ink-muted)" strokeWidth={1} vectorEffect="non-scaling-stroke" />
              ) : null}
            </svg>
            {isolatedDots.map((dot, idx) => (
              <span
                key={`dot-${idx}`}
                aria-hidden="true"
                className="pointer-events-none absolute size-2.5 -translate-x-1/2 -translate-y-1/2 rounded-full border-2 border-parchment-elevated bg-sky-deep"
                style={{ left: `${(dot.x / WIDTH) * 100}%`, top: `${(dot.y / HEIGHT) * 100}%` }}
              />
            ))}
            {activePoint && activeBucket ? (
              <>
                <span
                  aria-hidden="true"
                  className="pointer-events-none absolute size-2.5 -translate-x-1/2 -translate-y-1/2 rounded-full border-2 border-parchment-elevated bg-sky-deep"
                  style={{ left: `${(activePoint.x / WIDTH) * 100}%`, top: `${(activePoint.y / HEIGHT) * 100}%` }}
                />
                <span
                  aria-hidden="true"
                  className="pointer-events-none absolute -top-9 z-10 -translate-x-1/2 rounded-lg border-2 border-gold/70 bg-parchment-elevated px-2 py-0.5 text-[11.5px] whitespace-nowrap text-ink shadow-md"
                  style={{ left: `${Math.min(Math.max((activePoint.x / WIDTH) * 100, 14), 86)}%` }}
                >
                  <span className="font-extrabold">{formatValue(activePoint.tokens)}</span>
                  <span className="text-ink-muted"> · {formatTime(activeBucket.end)}</span>
                </span>
              </>
            ) : null}
          </div>
          {firstBucket && lastBucket ? (
            <div className="mt-1 flex items-center justify-between text-[10.5px] font-semibold tabular-nums text-ink-muted" aria-hidden="true">
              <span>{formatTime(firstBucket.start)}</span>
              {midTime !== null ? <span className="hidden sm:inline">{formatTime(midTime)}</span> : null}
              <span>{formatTime(lastBucket.end)}</span>
            </div>
          ) : null}
        </>
      )}
      {/* Persistent live region mounted across empty and populated states outside `role="img"`. */}
      <span role="status" aria-live="polite" className="sr-only">
        {statusText}
      </span>
    </div>
  );
}
