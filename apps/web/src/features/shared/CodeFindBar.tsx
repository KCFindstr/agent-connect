/**
 * VS Code-style floating find widget for the code and diff viewers: query box, match case toggle,
 * `2 / 14` counter, previous / next, Enter / Shift+Enter to step, Escape to close. `useCodeFind`
 * owns the state, computes matches over the rows a viewer renders, and scrolls the active match
 * into view; the viewer paints matches with `markFindRanges`.
 */
import { CaseSensitive, ChevronDown, ChevronUp, X } from "lucide-react";
import type { KeyboardEvent as ReactKeyboardEvent, ReactElement, RefObject } from "react";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";

import { useI18n } from "../../i18n";
import { cx } from "../../ui";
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
 * Find state over `rows` (the text a viewer currently renders). The active match scrolls into view
 * inside `scrollRef` whenever it changes.
 */
export function useCodeFind(rows: readonly FindRow[], scrollRef: RefObject<HTMLElement | null>): CodeFind {
  const [open, setOpen] = useState(false);
  const [query, setQueryState] = useState("");
  const [caseSensitive, setCaseSensitive] = useState(false);
  const [activeChoice, setActiveChoice] = useState(0);
  const [focusNonce, setFocusNonce] = useState(0);
  const [scrollNonce, setScrollNonce] = useState(0);

  const matches = useMemo(() => (open ? findTextMatches(rows, query, caseSensitive) : []), [open, rows, query, caseSensitive]);
  const active = matches.length === 0 ? -1 : Math.min(activeChoice, matches.length - 1);
  const ranges = useMemo(() => (matches.length === 0 ? EMPTY_RANGES : groupFindMatches(matches, active)), [matches, active]);

  useEffect(() => {
    if (active < 0) return;
    const hit = scrollRef.current?.querySelector(".rc-find-active");
    if (hit && typeof hit.scrollIntoView === "function") hit.scrollIntoView({ block: "center", inline: "nearest" });
  }, [active, scrollNonce, matches, scrollRef]);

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

function BarButton({ label, onClick, pressed, disabled, children }: { label: string; onClick: () => void; pressed?: boolean; disabled?: boolean; children: ReactElement }): ReactElement {
  return (
    <button
      type="button"
      aria-label={label}
      title={label}
      aria-pressed={pressed}
      disabled={disabled}
      onClick={onClick}
      className={cx(
        "inline-flex size-5 flex-none items-center justify-center rounded opacity-85 transition-colors [&>svg]:size-3.5",
        "hover:bg-white/12 hover:opacity-100 focus-visible:outline-2 focus-visible:outline-sky disabled:opacity-35",
        pressed && "bg-white/16 opacity-100 ring-1 ring-sky/70",
      )}
    >
      {children}
    </button>
  );
}

/** The floating bar; render inside a `relative` box over the scroller. Escape returns focus to `returnFocusRef`. */
export function CodeFindBar({ find, returnFocusRef, className }: { find: CodeFind; returnFocusRef?: RefObject<HTMLElement | null>; className?: string }): ReactElement | null {
  const { t } = useI18n();
  const inputRef = useRef<HTMLInputElement | null>(null);
  useEffect(() => {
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
    if (event.nativeEvent.isComposing) return;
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
    <div
      role="search"
      aria-label={t("find.label")}
      className={cx(
        "rc-find-bar absolute top-1.5 z-10 flex items-center gap-1 rounded-lg border border-white/15 bg-oak-deep px-1.5 py-1 text-parchment-elevated shadow-lg",
        className ?? "end-3",
      )}
    >
      <input
        ref={inputRef}
        type="text"
        value={find.query}
        spellCheck={false}
        aria-label={t("find.placeholder")}
        placeholder={t("find.placeholder")}
        onChange={(event) => find.setQuery(event.target.value)}
        onKeyDown={onKeyDown}
        className="w-[11rem] min-w-0 rounded border border-white/15 bg-black/25 px-1.5 py-0.5 font-mono text-[11.5px] text-parchment-elevated outline-none placeholder:text-parchment-elevated/45 focus:border-sky"
      />
      <BarButton label={t("find.matchCase")} pressed={find.caseSensitive} onClick={find.toggleCase}>
        <CaseSensitive />
      </BarButton>
      <span aria-live="polite" className={cx("min-w-[3.6rem] px-0.5 text-center font-mono text-[10.5px] tabular-nums opacity-85", total === 0 && find.query !== "" && "text-rose")}>
        {counter}
      </span>
      <BarButton label={t("find.prev")} disabled={total === 0} onClick={() => find.step(-1)}>
        <ChevronUp />
      </BarButton>
      <BarButton label={t("find.next")} disabled={total === 0} onClick={() => find.step(1)}>
        <ChevronDown />
      </BarButton>
      <BarButton label={t("find.close")} onClick={close}>
        <X />
      </BarButton>
    </div>
  );
}
