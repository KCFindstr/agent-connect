/**
 * VS Code-style floating find widget for the code and diff viewers: query box, match case toggle,
 * `2 / 14` counter, previous / next, Enter / Shift+Enter to step, Escape to close. `useCodeFind`
 * owns the state, computes matches over the rows a viewer renders, and scrolls the active match
 * into view; the viewer paints matches with `markFindRanges`.
 */
import { CaseSensitive, ChevronDown, ChevronUp, X } from "lucide-react";
import type { KeyboardEvent as ReactKeyboardEvent, ReactElement, RefObject } from "react";
import { useCallback, useMemo, useRef, useState } from "react";

import { isImeComposing } from "../../hooks";
import { useViewAction } from "../../hooks/useViewAction";
import { useI18n } from "../../i18n";
import { cx } from "../../ui";
import { ViewerToolButton } from "./ViewerChrome";
import type { FindMatch, FindRange, FindRow } from "./codeFind";
import { FIND_MAX_MATCHES, findTextMatches, groupFindMatches } from "./codeFind";

export interface CodeFind {
  open: boolean;
  query: string;
  caseSensitive: boolean;
  /** Index of the active match, or -1 when there is none. */
  active: number;
  matches: readonly FindMatch[];
  /** Match ranges per row key, empty while the bar is closed. */
  ranges: ReadonlyMap<number, readonly FindRange[]>;
  focusNonce: number;
  show: () => void;
  close: () => void;
  setQuery: (query: string) => void;
  toggleCase: () => void;
  step: (delta: 1 | -1) => void;
}

const EMPTY_RANGES: ReadonlyMap<number, readonly FindRange[]> = new Map();

/** True for Ctrl+F / Cmd+F without other modifiers. */
export function isFindShortcut(event: { key: string; ctrlKey: boolean; metaKey: boolean; shiftKey: boolean; altKey: boolean }): boolean {
  return (event.ctrlKey || event.metaKey) && !event.shiftKey && !event.altKey && event.key.toLowerCase() === "f";
}

/**
 * Find state over the rows of a viewer, read only while the bar is open. The active match scrolls into
 * view whenever it changes: through `reveal` when the viewer only draws the rows near the viewport.
 */
export function useCodeFind(rows: () => readonly FindRow[], scrollRef: RefObject<HTMLElement | null>, reveal?: (row: number) => void): CodeFind {
  const [open, setOpen] = useState(false);
  const [query, setQueryState] = useState("");
  const [caseSensitive, setCaseSensitive] = useState(false);
  const [activeChoice, setActiveChoice] = useState(0);
  const [focusNonce, setFocusNonce] = useState(0);
  const [scrollNonce, setScrollNonce] = useState(0);

  const searched = useMemo(() => (open ? rows() : []), [open, rows]);
  const matches = useMemo(() => findTextMatches(searched, query, caseSensitive), [searched, query, caseSensitive]);
  const active = matches.length === 0 ? -1 : Math.min(activeChoice, matches.length - 1);
  const ranges = useMemo(() => (matches.length === 0 ? EMPTY_RANGES : groupFindMatches(matches, active)), [matches, active]);

  useViewAction(() => {
    if (active < 0) return;
    const hit = scrollRef.current?.querySelector(".rc-find-active");
    if (hit && typeof hit.scrollIntoView === "function") hit.scrollIntoView({ block: "center", inline: "nearest" });
    else if (!hit) reveal?.(matches[active]!.row);
  }, [active, scrollNonce, query, caseSensitive, matches[active]?.row, matches[active]?.start]);

  const show = useCallback(() => {
    setOpen(true);
    setFocusNonce((n) => n + 1);
  }, []);
  const close = useCallback(() => setOpen(false), []);
  const setQuery = useCallback((next: string) => {
    setQueryState(next);
    setActiveChoice(0);
  }, []);
  const toggleCase = useCallback(() => {
    setCaseSensitive((value) => !value);
    setActiveChoice(0);
  }, []);
  const total = matches.length;
  const step = useCallback(
    (delta: 1 | -1) => {
      if (total === 0) return;
      setActiveChoice((current) => (Math.min(current, total - 1) + delta + total) % total);
      setScrollNonce((n) => n + 1);
    },
    [total],
  );

  return {
    open,
    query,
    caseSensitive,
    active,
    matches,
    ranges: open ? ranges : EMPTY_RANGES,
    focusNonce,
    show,
    close,
    setQuery,
    toggleCase,
    step,
  };
}

/** The floating bar; render inside a `relative` box over the scroller. Escape returns focus to `returnFocusRef`. */
export function CodeFindBar({ find, returnFocusRef, className }: { find: CodeFind; returnFocusRef?: RefObject<HTMLElement | null>; className?: string }): ReactElement | null {
  const { t } = useI18n();
  const inputRef = useRef<HTMLInputElement | null>(null);
  useViewAction(() => {
    if (!find.open) return;
    inputRef.current?.focus({ preventScroll: true });
    inputRef.current?.select();
  }, [find.open, find.focusNonce]);
  if (!find.open) return null;

  const total = find.matches.length;
  const counter =
    find.query === "" ? "" : total === 0 ? t("find.none") : `${find.active + 1} / ${total}${total >= FIND_MAX_MATCHES ? "+" : ""}`;
  const close = (): void => {
    find.close();
    returnFocusRef?.current?.focus({ preventScroll: true });
  };
  const onKeyDown = (event: ReactKeyboardEvent<HTMLInputElement>): void => {
    if (isImeComposing(event)) return;
    if (event.key === "Enter" || event.key === "F3") {
      event.preventDefault();
      find.step(event.shiftKey ? -1 : 1);
    } else if (event.key === "Escape") {
      event.preventDefault();
      event.stopPropagation();
      close();
    }
  };
  return (
    <div role="search" aria-label={t("find.label")} className={cx("rc-find-bar absolute top-2 z-10 flex items-center gap-1", className ?? "end-3")}>
      <input
        ref={inputRef}
        type="text"
        value={find.query}
        spellCheck={false}
        aria-label={t("find.placeholder")}
        placeholder={t("find.placeholder")}
        onChange={(event) => find.setQuery(event.target.value)}
        onKeyDown={onKeyDown}
        className="rc-find-input w-[11.5rem] min-w-0"
      />
      <ViewerToolButton icon={<CaseSensitive />} title={t("find.matchCase")} pressed={find.caseSensitive} onClick={find.toggleCase} />
      <span aria-live="polite" className={cx("rc-viewer-meta min-w-[3.6rem] px-0.5 text-center tabular-nums", total === 0 && find.query !== "" && "rc-find-none")}>
        {counter}
      </span>
      <ViewerToolButton icon={<ChevronUp />} title={t("find.prev")} disabled={total === 0} onClick={() => find.step(-1)} />
      <ViewerToolButton icon={<ChevronDown />} title={t("find.next")} disabled={total === 0} onClick={() => find.step(1)} />
      <ViewerToolButton icon={<X />} title={t("find.close")} onClick={close} />
    </div>
  );
}
