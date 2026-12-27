import type { ReactElement, ReactNode, RefObject } from "react";
import { useLayoutEffect, useRef } from "react";

import { openExternalUrl } from "../../../services/externalLinks";
import type { DraftHighlight } from "./composerModel";

const highlightStyles = {
  mention: "bg-lavender/25 ring-lavender/60",
  command: "bg-gold/25 ring-gold/70",
  file: "bg-mint/20 ring-mint/60",
};

/** Paint only backgrounds and underlines over the native text. Never replace the editing host
 * or add width to a token: wrapping, IME, selection, history and sending stay native. */
export function DraftHighlights({ input, text, highlights }: {
  input: RefObject<HTMLTextAreaElement | null>;
  text: string;
  highlights: readonly DraftHighlight[];
}): ReactElement {
  const layer = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    const field = input.current;
    const mirror = layer.current;
    if (!field || !mirror) return;
    const syncScroll = () => {
      mirror.scrollTop = field.scrollTop;
      mirror.scrollLeft = field.scrollLeft;
    };
    const fit = () => {
      // The border and scrollbar widths vary with the active theme and OS.
      const style = getComputedStyle(field);
      Object.assign(mirror.style, {
        left: field.clientLeft + "px", top: field.clientTop + "px",
        width: field.clientWidth + "px", height: field.clientHeight + "px",
        font: style.font, lineHeight: style.lineHeight, padding: style.padding,
        letterSpacing: style.letterSpacing, tabSize: style.tabSize,
      });
      syncScroll();
    };
    fit();
    const observer = new ResizeObserver(fit);
    observer.observe(field);
    field.addEventListener("scroll", syncScroll);
    return () => {
      observer.disconnect();
      field.removeEventListener("scroll", syncScroll);
    };
  }, [input]);

  const parts: ReactNode[] = [];
  let offset = 0;
  for (const { start, end, kind } of highlights) {
    if (start > offset) parts.push(<span aria-hidden key={offset}>{text.slice(offset, start)}</span>);
    const token = text.slice(start, end);
    parts.push(kind === "link" ? (
      <a
        key={start}
        href={token}
        title={token}
        target="_blank"
        rel="noopener noreferrer"
        className="pointer-events-auto cursor-pointer text-transparent! underline decoration-sky-deep underline-offset-2 hover:bg-sky/15 focus-visible:ring-2 focus-visible:ring-sky"
        onClick={(event) => {
          event.preventDefault();
          void openExternalUrl(token);
        }}
      >{token}</a>
    ) : (
      <span key={start} aria-hidden className={`box-decoration-clone rounded-md ring-1 ${highlightStyles[kind]}`}>{token}</span>
    ));
    offset = end;
  }
  return (
    <div ref={layer} className="pointer-events-none absolute select-none overflow-hidden whitespace-pre-wrap text-transparent [overflow-wrap:break-word]">
      {parts}<span aria-hidden>{text.slice(offset)}{text.endsWith("\n") ? "\n" : ""}</span>
    </div>
  );
}
