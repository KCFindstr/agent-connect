/** Tokens over time as plain columns. Every column can be hovered or reached with the arrow keys; a table holds the same numbers. */
import type { KeyboardEvent, PointerEvent, ReactElement } from "react";
import { useMemo, useRef, useState } from "react";

import { useI18n } from "../../i18n";
import { cx } from "../../ui";
import { formatUsd, useFormatters } from "../shared/format";
import type { ColumnUnit, UsageColumn } from "./usageMath";
import { niceMax } from "./usageMath";

const PLOT_HEIGHT = 132;
const TICKS = [1, 0.5, 0] as const;

const SHORT: Readonly<Record<ColumnUnit, Intl.DateTimeFormatOptions>> = {
  hour: { hour: "2-digit", minute: "2-digit" },
  day: { month: "short", day: "numeric" },
  week: { month: "short", day: "numeric" },
  month: { month: "short", year: "2-digit" },
};
const LONG: Readonly<Record<ColumnUnit, Intl.DateTimeFormatOptions>> = {
  hour: { weekday: "short", hour: "2-digit", minute: "2-digit" },
  day: { weekday: "short", month: "short", day: "numeric" },
  week: { month: "short", day: "numeric", year: "numeric" },
  month: { month: "long", year: "numeric" },
};

export interface UsageColumnsChartProps {
  unit: ColumnUnit;
  columns: readonly UsageColumn[];
  label: string;
  /** The source counts tokens but neither turns nor money. */
  tokensOnly?: boolean;
}

export function UsageColumnsChart({ unit, columns, label, tokensOnly = false }: UsageColumnsChartProps): ReactElement {
  const { t, locale } = useI18n();
  const { compact } = useFormatters();
  const [short, long] = useMemo(() => [new Intl.DateTimeFormat(locale, SHORT[unit]), new Intl.DateTimeFormat(locale, LONG[unit])], [locale, unit]);
  const plot = useRef<HTMLDivElement>(null);
  const [active, setActive] = useState<number | null>(null);
  const top = niceMax(Math.max(0, ...columns.map(({ tokens }) => tokens)));
  const current = active === null ? undefined : columns[active];
  const when = (column: UsageColumn): string => (unit === "week" ? t("stats.usage.weekOf", { date: long.format(column.start) }) : long.format(column.start));
  const details = (column: UsageColumn): string =>
    [
      t("stats.usage.tokens", { value: compact(column.tokens) }),
      ...(tokensOnly ? [] : [t("stats.usage.turns", { count: column.turns })]),
      ...(column.costUsd === null ? [] : [formatUsd(locale, column.costUsd)]),
    ].join(" · ");
  const every = Math.max(1, Math.ceil(columns.length / 7));
  const used = columns.filter(({ turns, tokens }) => turns > 0 || tokens > 0).reverse();

  const pick = (event: PointerEvent<HTMLDivElement>): void => {
    const rect = plot.current?.getBoundingClientRect();
    if (!rect || rect.width === 0 || columns.length === 0) return;
    const ratio = (event.clientX - rect.left) / rect.width;
    setActive(Math.min(Math.max(Math.floor(ratio * columns.length), 0), columns.length - 1));
  };
  const onKeyDown = (event: KeyboardEvent<HTMLDivElement>): void => {
    const step = event.key === "ArrowRight" ? 1 : event.key === "ArrowLeft" ? -1 : 0;
    if (step === 0 || columns.length === 0) return;
    event.preventDefault();
    setActive((index) => Math.min(Math.max((index ?? columns.length - 1) + step, 0), columns.length - 1));
  };

  return (
    <div className="flex min-w-0 flex-col gap-1.5 pt-2">
      <div className="grid min-w-0 grid-cols-[auto_minmax(0,1fr)] gap-x-2">
        <div className="relative w-10 text-[11.5px] font-semibold text-ink-muted" style={{ height: PLOT_HEIGHT }} aria-hidden="true">
          {TICKS.map((tick) => (
            <span key={tick} className="pcr-tabular absolute end-0 -translate-y-1/2 whitespace-nowrap" style={{ top: `${(1 - tick) * 100}%` }}>
              {compact(top * tick)}
            </span>
          ))}
        </div>
        <div
          ref={plot}
          role="img"
          tabIndex={0}
          aria-label={label}
          onPointerMove={pick}
          onPointerDown={pick}
          onPointerLeave={() => setActive(null)}
          onFocus={() => setActive((index) => index ?? columns.length - 1)}
          onBlur={() => setActive(null)}
          onKeyDown={onKeyDown}
          className="relative min-w-0 rounded-sm outline-none focus-visible:ring-[3px] focus-visible:ring-sky/40"
          style={{ height: PLOT_HEIGHT }}
        >
          {TICKS.map((tick) => (
            <span key={tick} aria-hidden="true" className="pointer-events-none absolute inset-x-0 h-px bg-gold/35" style={{ top: `${(1 - tick) * 100}%` }} />
          ))}
          <div className="absolute inset-0 flex items-end" aria-hidden="true">
            {columns.map((column, index) => (
              <span key={column.start} className="flex h-full min-w-0 flex-1 items-end justify-center px-px">
                <span
                  className={cx("w-full max-w-6 rounded-t-sm", index === active ? "bg-sky" : "bg-sky-deep")}
                  style={{ height: column.tokens > 0 ? `max(2px, ${(column.tokens / top) * 100}%)` : 0 }}
                />
              </span>
            ))}
          </div>
          {current && active !== null ? (
            <span
              aria-hidden="true"
              className="pointer-events-none absolute bottom-full z-10 mb-1 w-max max-w-[16rem] -translate-x-1/2 rounded-lg border-2 border-gold/70 bg-parchment-elevated px-2 py-1 text-center text-[12px] leading-snug text-ink shadow-md"
              style={{ left: `clamp(5.5rem, ${((active + 0.5) / columns.length) * 100}%, calc(100% - 5.5rem))` }}
            >
              <span className="block font-extrabold">{details(current)}</span>
              <span className="block text-ink-muted">{when(current)}</span>
            </span>
          ) : null}
        </div>
        <span aria-hidden="true" />
        <div className="relative mt-1 h-4 text-[11.5px] font-semibold text-ink-muted" aria-hidden="true">
          {columns.map((column, index) =>
            (columns.length - 1 - index) % every === 0 ? (
              <span key={column.start} className={cx("pcr-tabular absolute -translate-x-1/2 whitespace-nowrap", ((columns.length - 1 - index) / every) % 2 === 1 && "hidden sm:inline")} style={{ left: `clamp(1.25rem, ${((index + 0.5) / columns.length) * 100}%, calc(100% - 1.25rem))` }}>
                {short.format(column.start)}
              </span>
            ) : null,
          )}
        </div>
      </div>
      <span role="status" aria-live="polite" className="sr-only">
        {current ? `${when(current)}: ${details(current)}` : ""}
      </span>
      {used.length === 0 ? null : (
        <details className="text-[12.5px] text-ink-soft">
          <summary className="w-fit cursor-pointer rounded-sm font-bold outline-none focus-visible:ring-[3px] focus-visible:ring-sky/40">{t("stats.usage.asTable")}</summary>
          <div className="pcr-scroll mt-1 max-h-56 overflow-auto">
            <table className="w-full min-w-[18rem] border-separate border-spacing-0">
              <thead className="sticky top-0 z-10 bg-parchment text-[12px] text-ink-muted [&_th]:border-b [&_th]:border-gold/35 [&_th]:bg-inherit">
                <tr>
                  <th scope="col" className="px-2 py-1 text-start">{t("stats.usage.time")}</th>
                  <th scope="col" className="px-2 py-1 text-end">{t("stats.usage.column.tokens")}</th>
                  {tokensOnly ? null : <th scope="col" className="px-2 py-1 text-end">{t("stats.usage.column.turns")}</th>}
                  {tokensOnly ? null : <th scope="col" className="px-2 py-1 text-end">{t("stats.usage.usd")}</th>}
                </tr>
              </thead>
              <tbody className="pcr-tabular">
                {used.map((column) => (
                  <tr key={column.start} className="[&_td]:border-t [&_td]:border-gold/20 [&_th]:border-t [&_th]:border-gold/20">
                    <th scope="row" className="px-2 py-1 text-start font-semibold text-ink">{when(column)}</th>
                    <td className="px-2 py-1 text-end">{new Intl.NumberFormat(locale).format(column.tokens)}</td>
                    {tokensOnly ? null : <td className="px-2 py-1 text-end">{column.turns}</td>}
                    {tokensOnly ? null : <td className="px-2 py-1 text-end">{formatUsd(locale, column.costUsd)}</td>}
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </details>
      )}
    </div>
  );
}
