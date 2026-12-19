/**
 * Slim overview ruler beside the full diff viewer, like VS Code's: deletions (left lane) and additions
 * (right lane) drawn where they sit in the whole rendered diff, the visible viewport as a translucent
 * thumb, and the active change outlined. Clicking a mark jumps to its change; clicking elsewhere
 * scrolls that spot into the middle of the view.
 */
import type { MouseEvent as ReactMouseEvent, ReactElement, RefObject } from "react";
import { useCallback, useEffect, useLayoutEffect, useState } from "react";

import { useI18n } from "../../i18n";
import { cx } from "../../ui";

/** A run of consecutive rendered rows on one lane; `first` / `last` are row positions. */
export interface RulerRun {
  first: number;
  last: number;
  lane: "add" | "del";
  change: number | null;
}

interface RulerMark extends RulerRun {
  top: number;
  height: number;
}

/** Groups per-row lanes into runs; `lanes[i]` lists the lanes row `i` touches and the change it belongs to. */
export function rulerRuns(rows: ReadonlyArray<{ del: boolean; add: boolean; change: number | null }>): RulerRun[] {
  const runs: RulerRun[] = [];
  const open: { del: RulerRun | null; add: RulerRun | null } = { del: null, add: null };
  rows.forEach((row, position) => {
    for (const lane of ["del", "add"] as const) {
      const current = open[lane];
      if (!row[lane]) {
        open[lane] = null;
        continue;
      }
      if (current && current.last === position - 1 && current.change === row.change) {
        current.last = position;
      } else {
        const run: RulerRun = { first: position, last: position, lane, change: row.change };
        runs.push(run);
        open[lane] = run;
      }
    }
  });
  return runs;
}

const RULER_MIN_MARK = 0.004;

function estimate(runs: readonly RulerRun[], total: number): RulerMark[] {
  const rows = Math.max(1, total);
  return runs.map((run) => ({ ...run, top: run.first / rows, height: Math.max(RULER_MIN_MARK, (run.last - run.first + 1) / rows) }));
}

export interface DiffOverviewRulerProps {
  bodyRef: RefObject<HTMLDivElement | null>;
  runs: readonly RulerRun[];
  /** Rendered rows in the body (marks are estimated from this until the DOM is measured). */
  total: number;
  /** Body children before the first row (e.g. the split side headers). */
  rowOffset: number;
  activeChange: number;
  /** Changes whenever row heights may change (layout, wrap, expansion). */
  layoutKey: string;
  onJump: (change: number) => void;
}

export function DiffOverviewRuler({ bodyRef, runs, total, rowOffset, activeChange, layoutKey, onJump }: DiffOverviewRulerProps): ReactElement {
  const { t } = useI18n();
  const [marks, setMarks] = useState<RulerMark[]>(() => estimate(runs, total));
  const [view, setView] = useState<{ top: number; height: number }>({ top: 0, height: 1 });

  const measure = useCallback(() => {
    const body = bodyRef.current;
    if (!body) return;
    const height = Math.max(1, body.scrollHeight);
    const rows = body.children;
    const measured: RulerMark[] = [];
    for (const run of runs) {
      const first = rows[rowOffset + run.first];
      const last = rows[rowOffset + run.last];
      if (!(first instanceof HTMLElement) || !(last instanceof HTMLElement)) {
        setMarks(estimate(runs, total));
        return;
      }
      const top = first.offsetTop / height;
      const bottom = (last.offsetTop + last.offsetHeight) / height;
      measured.push({ ...run, top, height: Math.max(RULER_MIN_MARK, bottom - top) });
    }
    setMarks(measured);
    setView({ top: body.scrollTop / height, height: Math.min(1, body.clientHeight / height) });
  }, [bodyRef, runs, rowOffset, total]);

  useLayoutEffect(() => {
    measure();
  }, [measure, layoutKey]);

  useEffect(() => {
    const body = bodyRef.current;
    if (!body) return undefined;
    let frame = 0;
    const onScroll = (): void => {
      if (frame) return;
      frame = window.requestAnimationFrame(() => {
        frame = 0;
        const height = Math.max(1, body.scrollHeight);
        setView({ top: body.scrollTop / height, height: Math.min(1, body.clientHeight / height) });
      });
    };
    body.addEventListener("scroll", onScroll, { passive: true });
    const observer = typeof ResizeObserver === "function" ? new ResizeObserver(() => measure()) : null;
    observer?.observe(body);
    return () => {
      body.removeEventListener("scroll", onScroll);
      observer?.disconnect();
      if (frame) window.cancelAnimationFrame(frame);
    };
  }, [bodyRef, measure]);

  const scrollToFraction = (event: ReactMouseEvent<HTMLDivElement>): void => {
    const body = bodyRef.current;
    if (!body) return;
    const box = event.currentTarget.getBoundingClientRect();
    const fraction = box.height > 0 ? (event.clientY - box.top) / box.height : 0;
    body.scrollTo({ top: Math.max(0, fraction * body.scrollHeight - body.clientHeight / 2) });
  };

  return (
    // Pointer-only shortcut: keyboard users have Previous / Next change (F7 / Shift+F7) instead.
    <div className="rc-diff-ruler relative w-3 flex-none cursor-pointer" aria-hidden="true" title={t("diff.ruler")} onClick={scrollToFraction}>
      {view.height < 1 ? (
        <span className="rc-diff-ruler-view pointer-events-none absolute inset-x-0" style={{ top: `${view.top * 100}%`, height: `${view.height * 100}%` }} />
      ) : null}
      {marks.map((mark) => (
        <button
          key={`${mark.lane}:${mark.first}`}
          type="button"
          tabIndex={-1}
          data-lane={mark.lane}
          data-active={mark.change !== null && mark.change === activeChange ? "true" : undefined}
          className={cx("rc-diff-ruler-mark absolute", mark.lane === "del" ? "start-[2px]" : "end-[2px]")}
          style={{ top: `${mark.top * 100}%`, height: `max(2px, ${mark.height * 100}%)` }}
          onClick={(event) => {
            event.stopPropagation();
            if (mark.change !== null) onJump(mark.change);
          }}
        />
      ))}
    </div>
  );
}
