/** How much of one account limit was left lately, and where the current pace leads by its reset. */
import type { AccountQuotaRecord } from "@acr/shared-types";
import type { KeyboardEvent, PointerEvent, ReactElement } from "react";
import { useMemo, useRef, useState } from "react";

import { useI18n } from "../../i18n";
import { useGuildStore } from "../../stores";
import { formatDuration } from "../shared/format";
import { readAllPages } from "../shared/pages";
import { useClientQuery, useReloadOn } from "../shared/useClientQuery";
import { useNow } from "../shared/useNow";
import type { QuotaPoint } from "./quotaMath";
import { forecastQuota, formatQuotaPercent, pointRuns, quotaLeft, quotaPoints, trendSpan, windowLength } from "./quotaMath";

const HEIGHT = 84;
const DAY = 86_400_000;
const TABLE_ROWS = 60;

function stepPath(run: readonly QuotaPoint[], x: (at: number) => number, y: (used: number) => number, end: number | null): string {
  const first = run[0];
  if (!first) return "";
  const steps = run.slice(1).map(({ at, used }) => `H${x(at).toFixed(2)}V${y(used).toFixed(2)}`);
  return `M${x(first.at).toFixed(2)} ${y(first.used).toFixed(2)}${steps.join("")}${end === null ? "" : `H${x(end).toFixed(2)}`}`;
}

export function QuotaTrend({ record }: { record: AccountQuotaRecord }): ReactElement | null {
  const { t, locale } = useI18n();
  const now = useNow(30_000);
  const supported = useGuildStore((state) => state.capabilities.quotaHistory);
  const length = windowLength(record.limitBucket);
  const span = trendSpan(length);
  const { provider, accountId, limitBucket } = record;
  const query = useClientQuery(`quota:${provider}:${accountId}:${limitBucket}`, supported, async (client) => {
    const to = Date.now();
    const window = { provider, accountId, bucket: limitBucket, from: new Date(to - span).toISOString(), to: new Date(to).toISOString() };
    return (await readAllPages((page) => client.listQuotaHistory({ ...window, ...page }))).items;
  });
  useReloadOn(record.observedAt, query.reload);
  const [active, setActive] = useState<number | null>(null);
  const plot = useRef<HTMLDivElement>(null);
  const points = useMemo(() => quotaPoints(query.data ?? []), [query.data]);
  const resetsAt = record.resetsAt ? Date.parse(record.resetsAt) : Number.NaN;
  const reset = Number.isNaN(resetsAt) || resetsAt <= now ? null : resetsAt;
  if (!supported || points.length < 2) return null;

  const from = now - span;
  const to = reset ?? now;
  const x = (at: number): number => ((at - from) / (to - from)) * 100;
  // The chart shows what is left: a full limit sits at the top and falls as it is used.
  const y = (used: number): number => (1 - quotaLeft(used)) * 100;
  const maxGap = Math.max(2 * 3_600_000, (length ?? DAY) / 7);
  const runs = pointRuns(points, maxGap);
  const last = points[points.length - 1] as QuotaPoint;
  const forecast = forecastQuota(points, reset, length, now);
  const goal = forecast.kind === "full" && forecast.rate > 0 ? { at: forecast.at, used: 1 } : forecast.kind === "below" && reset !== null ? { at: reset, used: forecast.used } : null;
  const when = new Intl.DateTimeFormat(locale, span > DAY ? { month: "short", day: "numeric", hour: "2-digit", minute: "2-digit" } : { weekday: "short", hour: "2-digit", minute: "2-digit" });
  const edge = new Intl.DateTimeFormat(locale, span > DAY ? { month: "short", day: "numeric" } : { weekday: "short", hour: "2-digit", minute: "2-digit" });
  const percent = (used: number): string => t("common.percent", { value: formatQuotaPercent(quotaLeft(used), locale) });
  const current = active === null ? undefined : points[active];
  const sentence =
    forecast.kind === "full" ? (forecast.rate === 0 ? t("stats.quota.forecast.full") : t("stats.quota.forecast.reached", { time: when.format(forecast.at), early: formatDuration(locale, Math.max(0, (reset ?? forecast.at) - forecast.at)) }))
    : forecast.kind === "below" ? t("stats.quota.forecast.below", { value: formatQuotaPercent(quotaLeft(forecast.used), locale) })
    : forecast.kind === "steady" ? t("stats.quota.forecast.steady")
    : null;

  const nearest = (at: number): number => points.reduce((best, point, index) => (Math.abs(point.at - at) < Math.abs((points[best] as QuotaPoint).at - at) ? index : best), 0);
  const pick = (event: PointerEvent<HTMLDivElement>): void => {
    const rect = plot.current?.getBoundingClientRect();
    if (rect && rect.width > 0) setActive(nearest(from + ((event.clientX - rect.left) / rect.width) * (to - from)));
  };
  const onKeyDown = (event: KeyboardEvent<HTMLDivElement>): void => {
    const step = event.key === "ArrowRight" ? 1 : event.key === "ArrowLeft" ? -1 : 0;
    if (step === 0) return;
    event.preventDefault();
    setActive((index) => Math.min(Math.max((index ?? points.length - 1) + step, 0), points.length - 1));
  };

  return (
    <div className="flex min-w-0 flex-col gap-1 pt-1.5">
      <div className="grid min-w-0 grid-cols-[auto_minmax(0,1fr)] gap-x-1.5">
        <div className="relative w-9 text-[11px] font-semibold text-ink-muted" style={{ height: HEIGHT }} aria-hidden="true">
          {[0, 0.5, 1].map((tick) => (
            <span key={tick} className="pcr-tabular absolute end-0 -translate-y-1/2" style={{ top: `${y(tick)}%` }}>{percent(tick)}</span>
          ))}
        </div>
        <div
          ref={plot}
          role="img"
          tabIndex={0}
          aria-label={t("stats.quota.trend", { now: percent(last.used) })}
          onPointerMove={pick}
          onPointerDown={pick}
          onPointerLeave={() => setActive(null)}
          onFocus={() => setActive((index) => index ?? points.length - 1)}
          onBlur={() => setActive(null)}
          onKeyDown={onKeyDown}
          className="relative min-w-0 rounded-sm outline-none focus-visible:ring-[3px] focus-visible:ring-sky/40"
          style={{ height: HEIGHT }}
        >
          <svg viewBox="0 0 100 100" preserveAspectRatio="none" aria-hidden="true" className="absolute inset-0 h-full w-full overflow-visible">
            {[0, 50, 100].map((line) => (
              <line key={line} x1={0} x2={100} y1={line} y2={line} className="stroke-gold/35" strokeWidth={1} vectorEffect="non-scaling-stroke" />
            ))}
            {reset === null ? null : <line x1={x(now)} x2={x(now)} y1={0} y2={100} className="stroke-ink-muted/50" strokeWidth={1} vectorEffect="non-scaling-stroke" />}
            {runs.map((run, index) => (
              <path key={`${run[0]?.at}:${index}`} d={stepPath(run, x, y, index === runs.length - 1 && now - last.at <= maxGap ? now : null)} fill="none" className="stroke-sky-deep" strokeWidth={2} strokeLinejoin="round" strokeLinecap="round" vectorEffect="non-scaling-stroke" />
            ))}
            {goal === null ? null : <line x1={x(last.at)} y1={y(last.used)} x2={x(goal.at)} y2={y(goal.used)} className="stroke-sky-deep" strokeWidth={2} strokeDasharray="2 5" strokeLinecap="round" vectorEffect="non-scaling-stroke" />}
            {current ? <line x1={x(current.at)} x2={x(current.at)} y1={0} y2={100} className="stroke-ink" strokeWidth={1} vectorEffect="non-scaling-stroke" /> : null}
          </svg>
          {current ? (
            <>
              <span aria-hidden="true" className="pointer-events-none absolute size-2.5 -translate-x-1/2 -translate-y-1/2 rounded-full border-2 border-parchment-elevated bg-sky-deep" style={{ left: `${x(current.at)}%`, top: `${y(current.used)}%` }} />
              <span
                aria-hidden="true"
                className="pointer-events-none absolute bottom-full z-10 mb-1 w-max -translate-x-1/2 rounded-lg border-2 border-gold/70 bg-parchment-elevated px-2 py-1 text-center text-[12px] leading-snug text-ink shadow-md"
                style={{ left: `clamp(4rem, ${x(current.at)}%, calc(100% - 4rem))` }}
              >
                <span className="block font-extrabold">{t("ledgers.quotaLeft", { value: formatQuotaPercent(quotaLeft(current.used), locale) })}</span>
                <span className="block text-ink-muted">{when.format(current.at)}</span>
              </span>
            </>
          ) : null}
        </div>
        <span aria-hidden="true" />
        <div className="mt-0.5 flex justify-between gap-2 text-[11px] font-semibold text-ink-muted" aria-hidden="true">
          <span className="whitespace-nowrap">{edge.format(from)}</span>
          <span className="whitespace-nowrap">{reset === null ? t("stats.quota.axis.now") : t("stats.quota.axis.reset", { time: edge.format(reset) })}</span>
        </div>
      </div>
      <span role="status" aria-live="polite" className="sr-only">{current ? `${when.format(current.at)}: ${percent(current.used)}` : ""}</span>
      {sentence ? <p className="text-[12.5px] leading-snug font-semibold text-ink-soft">{sentence}</p> : null}
      <details className="text-[12px] text-ink-soft">
        <summary className="w-fit cursor-pointer rounded-sm font-bold outline-none focus-visible:ring-[3px] focus-visible:ring-sky/40">{t("stats.usage.asTable")}</summary>
        <div className="pcr-scroll mt-1 max-h-40 overflow-auto">
          <table className="w-full border-collapse">
            <tbody className="pcr-tabular">
              {points.slice(-TABLE_ROWS).reverse().map((point, index) => (
                <tr key={`${point.at}:${index}`} className="border-t border-gold/20">
                  <th scope="row" className="px-2 py-1 text-start font-semibold text-ink">{when.format(point.at)}</th>
                  <td className="px-2 py-1 text-end">{percent(point.used)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </details>
    </div>
  );
}
