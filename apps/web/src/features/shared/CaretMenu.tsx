/**
 * Holds a suggestion menu right above the line being typed, instead of above the whole text field.
 * Without room there it opens below that line.
 */
import type { ReactElement, ReactNode, RefObject } from "react";
import { useCallback, useLayoutEffect, useRef } from "react";

/** Header row, gap below the menu, its border and a small margin at the top. */
const MENU_CHROME_PX = 60;
const MIN_LIST_PX = 56;
/** Room for about three agents. With less above the line and more below it, the menu opens below. */
const ENOUGH_LIST_PX = 140;
const COPIED_STYLES = ["font", "lineHeight", "letterSpacing", "wordSpacing", "tabSize", "padding", "textIndent", "textTransform", "direction"] as const;

/** The caret's line inside the text of `field`, before scrolling. `mirror` must wrap text like the field. */
function caretLine(field: HTMLTextAreaElement, mirror: HTMLElement): { top: number; height: number } {
  const style = getComputedStyle(field);
  for (const name of COPIED_STYLES) mirror.style[name] = style[name];
  mirror.style.width = `${field.clientWidth}px`;
  // The last line of a mirror needs a character of its own, or it has no height.
  mirror.textContent = `${field.value}\u200b`;
  const text = mirror.firstChild;
  if (!text) return { top: 0, height: 0 };
  const caret = field.selectionStart;
  // The character before the caret is part of what is typed. After a line break it is the next one.
  const at = caret > 0 && field.value[caret - 1] !== "\n" ? caret - 1 : caret;
  const range = document.createRange();
  range.setStart(text, at);
  range.setEnd(text, at + 1);
  const box = range.getBoundingClientRect();
  return { top: box.top - mirror.getBoundingClientRect().top, height: box.height };
}

/** What can be seen around `element`: the window, less what the scrolling boxes around it cut off. */
function visibleRange(element: HTMLElement): { top: number; bottom: number } {
  // On a tablet the on-screen keyboard shrinks only the visual viewport.
  const view = window.visualViewport;
  let top = view?.offsetTop ?? 0;
  let bottom = top + (view?.height ?? window.innerHeight);
  for (let box = element.parentElement; box; box = box.parentElement) {
    if (getComputedStyle(box).overflowY === "visible") continue;
    const edges = box.getBoundingClientRect();
    top = Math.max(top, edges.top);
    bottom = Math.min(bottom, edges.bottom);
  }
  return { top, bottom };
}

/** Put it in the positioned box around the field. The menu inside keeps `absolute bottom-full`. */
export function CaretMenu({ input, children }: { input: RefObject<HTMLTextAreaElement | null>; children: ReactNode }): ReactElement {
  const lineRef = useRef<HTMLDivElement>(null);
  const mirrorRef = useRef<HTMLDivElement>(null);

  const place = useCallback((): void => {
    const field = input.current;
    const line = lineRef.current;
    const mirror = mirrorRef.current;
    const box = line?.offsetParent;
    if (!field || !line || !mirror || !box) return;
    const top = field.getBoundingClientRect().top + field.clientTop;
    const caret = caretLine(field, mirror);
    const inField = (y: number): number => Math.min(Math.max(y, top), top + field.clientHeight);
    const lineTop = inField(top + caret.top - field.scrollTop);
    const lineBottom = inField(top + caret.top + caret.height - field.scrollTop);
    const seen = visibleRange(line);
    const above = lineTop - seen.top - MENU_CHROME_PX;
    const below = seen.bottom - lineBottom - MENU_CHROME_PX;
    const opensBelow = above < ENOUGH_LIST_PX && below > above;
    line.style.top = `${lineTop - box.getBoundingClientRect().top - box.clientTop}px`;
    line.style.height = `${lineBottom - lineTop}px`;
    line.style.setProperty("--menu-room", `${Math.max(MIN_LIST_PX, opensBelow ? below : above)}px`);
    line.toggleAttribute("data-below", opensBelow);
  }, [input]);

  // No dependency list: every key and every caret move renders the composer, and the line may have changed.
  useLayoutEffect(place);

  useLayoutEffect(() => {
    // The menu's own list scrolls too, but that moves nothing.
    const onScroll = (event: Event): void => {
      if (!(event.target instanceof Node && lineRef.current?.contains(event.target))) place();
    };
    // The field grows with its text a moment after this menu is placed.
    const observer = new ResizeObserver(place);
    if (input.current) observer.observe(input.current);
    window.addEventListener("resize", place);
    window.addEventListener("scroll", onScroll, true);
    return () => {
      observer.disconnect();
      window.removeEventListener("resize", place);
      window.removeEventListener("scroll", onScroll, true);
    };
  }, [input, place]);

  return (
    <div ref={lineRef} className="pointer-events-none absolute inset-x-0 z-10 *:pointer-events-auto data-below:[&>.pcr-panel]:top-full data-below:[&>.pcr-panel]:bottom-auto data-below:[&>.pcr-panel]:mt-2">
      <div ref={mirrorRef} aria-hidden className="invisible fixed top-0 left-0 whitespace-pre-wrap [overflow-wrap:break-word]" />
      {children}
    </div>
  );
}
