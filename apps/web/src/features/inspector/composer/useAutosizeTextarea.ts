/**
 * Grows a textarea with its content: the height follows `scrollHeight`, so it falls back to the
 * `rows` / `min-height` base when cleared, re-measures when the drawer/textarea width changes
 * (`ResizeObserver`), and CSS `max-height` caps it (the field scrolls beyond).
 */
import type { RefObject } from "react";
import { useLayoutEffect } from "react";

function measureTextareaHeight(element: HTMLTextAreaElement): void {
  element.style.height = "auto";
  // border-box sizing: `scrollHeight` covers content + padding, the offset delta adds the borders.
  const borders = element.offsetHeight - element.clientHeight;
  element.style.height = `${element.scrollHeight + borders}px`;
}

export function useAutosizeTextarea(ref: RefObject<HTMLTextAreaElement | null>, value: string): void {
  useLayoutEffect(() => {
    const element = ref.current;
    if (!element) return;
    measureTextareaHeight(element);
    if (typeof ResizeObserver === "undefined") return;
    let lastWidth = element.clientWidth;
    const observer = new ResizeObserver(() => {
      if (element.clientWidth === lastWidth) return;
      lastWidth = element.clientWidth;
      measureTextareaHeight(element);
    });
    observer.observe(element);
    return () => observer.disconnect();
  }, [ref, value]);
}
