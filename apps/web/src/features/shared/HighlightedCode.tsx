/**
 * Syntax-highlighted code surfaces built from `highlightCode` tokens as plain React nodes (no HTML
 * injection): the compact chat `CodeBlock` (language, line count, 1-click copy) and the line-numbered
 * `CodeLinesView` used by the workbench file and artifact viewers. Every viewer row carries
 * `data-line={n}` so line-range and comment tools can anchor to it later.
 */
import { Check, Copy } from "lucide-react";
import type { CSSProperties, PointerEvent as ReactPointerEvent, ReactElement, ReactNode, RefObject } from "react";
import { Fragment, memo, useCallback, useEffect, useMemo, useRef, useState } from "react";

import { useI18n } from "../../i18n";
import { cx, useLatestRef } from "../../ui";
import { BidiSafeText, hasHiddenControls } from "./bidiSafe";
import { writeClipboardText } from "./clipboard";
import type { HighlightToken } from "./highlightCode";
import { highlightCode, splitHighlightLines } from "./highlightCode";

/** Renders highlight tokens; plain runs stay bare text nodes so long files keep a small DOM. */
export function HighlightTokens({ tokens, revealControls }: { tokens: readonly HighlightToken[]; revealControls: boolean }): ReactElement {
  return (
    <>
      {tokens.map((token, index) => {
        const text = revealControls ? <BidiSafeText text={token.text} /> : token.text;
        return token.kind === "plain" ? (
          <Fragment key={index}>{text}</Fragment>
        ) : (
          <span key={index} className={`hl-${token.kind}`}>
            {text}
          </span>
        );
      })}
    </>
  );
}

const COPIED_RESET_MS = 1600;

/** Clipboard copy with a short-lived "copied" flag for inline button feedback. */
export function useCopyFeedback(): { copied: boolean; copy: (text: string) => void } {
  const [copied, setCopied] = useState(false);
  const timerRef = useRef<number | null>(null);
  useEffect(
    () => () => {
      if (timerRef.current !== null) window.clearTimeout(timerRef.current);
    },
    [],
  );
  const copy = useCallback((text: string) => {
    void writeClipboardText(text).then(
      () => {
        setCopied(true);
        if (timerRef.current !== null) window.clearTimeout(timerRef.current);
        timerRef.current = window.setTimeout(() => {
          timerRef.current = null;
          setCopied(false);
        }, COPIED_RESET_MS);
      },
      () => undefined,
    );
  }, []);
  return { copied, copy };
}

/** Lines in a snippet, not counting the empty remainder after a final newline. */
export function countCodeLines(code: string): number {
  if (code.length === 0) return 0;
  let lines = 1;
  for (let i = 0; i < code.length; i += 1) {
    if (code.charCodeAt(i) === 10) lines += 1;
  }
  return code.endsWith("\n") ? lines - 1 : lines;
}

/** Small icon + label button for the dark console header bands. */
export function ConsoleHeaderButton({
  icon,
  label,
  onClick,
  title,
  pressed,
  labelClassName,
}: {
  icon: ReactNode;
  label?: string;
  onClick: () => void;
  title?: string;
  pressed?: boolean;
  /** Lets narrow toolbars visually hide the label (e.g. a container-query `sr-only`). */
  labelClassName?: string;
}): ReactElement {
  return (
    <button
      type="button"
      onClick={onClick}
      title={title ?? label}
      aria-label={label ? undefined : title}
      aria-pressed={pressed}
      className={cx(
        "inline-flex flex-none items-center gap-1 rounded-md px-1.5 py-0.5 text-[11px] font-bold opacity-85 transition-colors",
        "hover:bg-white/12 hover:opacity-100 focus-visible:outline-2 focus-visible:outline-sky",
        "[&>svg]:size-3.5",
        pressed && "bg-white/14 opacity-100",
      )}
    >
      {icon}
      {label ? <span className={labelClassName}>{label}</span> : null}
    </button>
  );
}

export interface HighlightedPreProps {
  code: string;
  lang: string;
  className?: string;
}

/** Highlighted `<pre><code>` body without chrome (also used for HTML Source mode). */
export function HighlightedPre({ code, lang, className }: HighlightedPreProps): ReactElement {
  const tokens = useMemo(() => highlightCode(code, lang), [code, lang]);
  const revealControls = useMemo(() => hasHiddenControls(code), [code]);
  return (
    <pre
      dir="ltr"
      style={{ unicodeBidi: "isolate" }}
      className={cx("pcr-scroll overflow-auto px-3 py-2 font-mono text-[12px] leading-[1.6] whitespace-pre", className)}
    >
      <code>
        <HighlightTokens tokens={tokens} revealControls={revealControls} />
      </code>
    </pre>
  );
}

export interface CodeBlockProps {
  code: string;
  lang: string;
}

/** Chat code fence: language badge, line count, and copy, over a theme-aware highlighted body. */
export function CodeBlock({ code, lang }: CodeBlockProps): ReactElement {
  const { t } = useI18n();
  const { copied, copy } = useCopyFeedback();
  const lines = countCodeLines(code);
  const label = lang.trim() || "text";
  return (
    <div dir="ltr" className="rc-code overflow-hidden rounded-xl border-2 border-oak bg-oak-deep shadow-sm">
      <div className="pcr-wood-grain flex min-w-0 items-center gap-2 px-2.5 py-0.5 text-[11px] font-bold text-parchment-elevated">
        <span className="min-w-0 truncate font-mono tracking-wide uppercase">{label}</span>
        <span className="flex-none opacity-70">{t("richOutput.code.lines", { count: lines })}</span>
        <span className="ms-auto" />
        <ConsoleHeaderButton
          icon={copied ? <Check /> : <Copy />}
          label={copied ? t("richOutput.code.copied") : t("richOutput.code.copy")}
          onClick={() => copy(code)}
        />
      </div>
      <HighlightedPre code={code} lang={lang} className="max-h-[26rem]" />
    </div>
  );
}

export interface CodeLinesViewProps {
  code: string;
  lang: string;
  /** First highlighted (and scrolled-to) line, 1-based. */
  focusStart?: number;
  /** Last highlighted line; defaults to `focusStart`. */
  focusEnd?: number;
  /** Monotonic trigger bumped whenever a caller re-focuses the same line after scrolling away. */
  focusNonce?: number;
  ariaLabel?: string;
  className?: string;
  /** Lines the reviewer is currently selecting (1-based, inclusive). */
  selectedRange?: { startLine: number; endLine: number } | null;
  /** Lines that already carry a queued review comment. */
  commentedLines?: ReadonlySet<number>;
  /** Makes the line-number gutter interactive (press to start a line range). */
  onGutterPointerDown?: (line: number, event: ReactPointerEvent<HTMLSpanElement>) => void;
  /** Fires while the pointer drags across gutters, to extend the range. */
  onGutterPointerEnter?: (line: number) => void;
  /** Receives the scroll container, for selection tools that need to find rows inside it. */
  containerRef?: RefObject<HTMLDivElement | null>;
}

interface CodeLineRowProps {
  lineNumber: number;
  tokens: readonly HighlightToken[];
  revealControls: boolean;
  focused: boolean;
  selected: boolean;
  commented: boolean;
  interactive: boolean;
  onGutterPointerDown: (line: number, event: ReactPointerEvent<HTMLSpanElement>) => void;
  onGutterPointerEnter: (line: number) => void;
}

/** One numbered row; memoized so a range drag only re-renders the rows whose state changed. */
const CodeLineRow = memo(function CodeLineRow({
  lineNumber,
  tokens,
  revealControls,
  focused,
  selected,
  commented,
  interactive,
  onGutterPointerDown,
  onGutterPointerEnter,
}: CodeLineRowProps): ReactElement {
  return (
    <div
      className="rc-line"
      data-line={lineNumber}
      data-focus={focused ? "true" : undefined}
      data-selected={selected ? "true" : undefined}
      data-commented={commented ? "true" : undefined}
    >
      <span
        className="rc-line-gutter"
        aria-hidden="true"
        data-interactive={interactive ? "true" : undefined}
        onPointerDown={interactive ? (event) => onGutterPointerDown(lineNumber, event) : undefined}
        onPointerEnter={interactive ? () => onGutterPointerEnter(lineNumber) : undefined}
      >
        {lineNumber}
      </span>
      <span className="rc-line-code" data-line-text="">
        <HighlightTokens tokens={tokens} revealControls={revealControls} />
      </span>
    </div>
  );
});

/**
 * Line-numbered, highlighted viewer that fills its parent and owns the scroll. Rows sit inside a
 * `min-w-full w-max` sheet so long lines scroll horizontally cleanly without clipping while the
 * sticky line-number gutter remains pinned.
 */
export function CodeLinesView({
  code,
  lang,
  focusStart,
  focusEnd,
  focusNonce,
  ariaLabel,
  className,
  selectedRange,
  commentedLines,
  onGutterPointerDown,
  onGutterPointerEnter,
  containerRef,
}: CodeLinesViewProps): ReactElement {
  const scrollerRef = useRef<HTMLDivElement | null>(null);
  const setScroller = useCallback(
    (node: HTMLDivElement | null) => {
      scrollerRef.current = node;
      if (containerRef) containerRef.current = node;
    },
    [containerRef],
  );
  const interactive = onGutterPointerDown !== undefined;
  const downRef = useLatestRef(onGutterPointerDown);
  const enterRef = useLatestRef(onGutterPointerEnter);
  const handleDown = useCallback((line: number, event: ReactPointerEvent<HTMLSpanElement>) => downRef.current?.(line, event), [downRef]);
  const handleEnter = useCallback((line: number) => enterRef.current?.(line), [enterRef]);
  const lines = useMemo(() => {
    const split = splitHighlightLines(highlightCode(code, lang));
    if (split.length > 1 && code.endsWith("\n") && (split[split.length - 1]?.length ?? 0) === 0) split.pop();
    return split;
  }, [code, lang]);
  const revealControls = useMemo(() => hasHiddenControls(code), [code]);
  const first = focusStart !== undefined && focusStart > 0 ? focusStart : undefined;
  const last = first === undefined ? undefined : Math.max(first, focusEnd ?? first);

  useEffect(() => {
    if (first === undefined) return;
    const scroller = scrollerRef.current;
    const row = scroller?.querySelector<HTMLElement>(`[data-line="${first}"]`);
    if (!scroller || !row) return;
    const scrollerRect = scroller.getBoundingClientRect();
    const rowRect = row.getBoundingClientRect();
    const targetTop = Math.max(0, scroller.scrollTop + (rowRect.top - scrollerRect.top) - (scroller.clientHeight - rowRect.height) / 2);
    if (typeof scroller.scrollTo === "function") {
      scroller.scrollTo({ top: targetTop });
    } else {
      scroller.scrollTop = targetTop;
    }
  }, [first, last, focusNonce, lines]);

  const style: CSSProperties & Record<"--rc-digits", string> = { "--rc-digits": String(Math.max(2, String(lines.length).length)) };
  return (
    <div
      ref={setScroller}
      dir="ltr"
      tabIndex={0}
      role="region"
      aria-label={ariaLabel}
      style={style}
      className={cx("rc-code pcr-scroll min-h-0 overflow-auto bg-oak-deep py-1.5 font-mono text-[12.5px] leading-[20px]", className)}
    >
      <div className="rc-lines-inner min-w-full w-max">
        {lines.map((tokens, index) => {
          const lineNumber = index + 1;
          const focused = first !== undefined && last !== undefined && lineNumber >= first && lineNumber <= last;
          const selected = selectedRange != null && lineNumber >= selectedRange.startLine && lineNumber <= selectedRange.endLine;
          return (
            <CodeLineRow
              key={lineNumber}
              lineNumber={lineNumber}
              tokens={tokens}
              revealControls={revealControls}
              focused={focused}
              selected={selected}
              commented={commentedLines?.has(lineNumber) ?? false}
              interactive={interactive}
              onGutterPointerDown={handleDown}
              onGutterPointerEnter={handleEnter}
            />
          );
        })}
      </div>
    </div>
  );
}
