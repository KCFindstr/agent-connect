/**
 * Grows a textarea with its content: the height follows `scrollHeight`, so it falls back to the
 * `rows` / `min-height` base when cleared, re-measures when the drawer/textarea width changes
 * (`ResizeObserver`), and CSS `max-height` caps it (the field scrolls beyond).
 */
import type { RefObject } from "react";
import { useLayoutEffect, useRef } from "react";

interface Fit {
  element: HTMLTextAreaElement;
  value: string;
  /** `scrollHeight` at this fit: the same number later means the text needs the same room. */
  content: number;
  /** The text fits the smallest height, so shorter text cannot make the field smaller. */
  smallest: boolean;
}

function fitHeight(element: HTMLTextAreaElement, value: string): Fit {
  element.style.height = "auto";
  const smallest = element.scrollHeight <= element.clientHeight;
  // border-box sizing: `scrollHeight` covers content + padding, the offset delta adds the borders.
  const borders = element.offsetHeight - element.clientHeight;
  element.style.height = `${element.scrollHeight + borders}px`;
  return { element, value, content: element.scrollHeight, smallest };
}

/** Whether `after` is `before` with something typed into it and nothing taken away. */
export function onlyAdded(before: string, after: string): boolean {
  if (after.length < before.length) return false;
  let same = 0;
  while (same < before.length && before[same] === after[same]) same += 1;
  return after.endsWith(before.slice(same));
}

function watchWidth(element: HTMLElement, onChange: () => void): () => void {
  if (typeof ResizeObserver === "undefined") return () => undefined;
  let lastWidth = element.clientWidth;
  const observer = new ResizeObserver(() => {
    if (element.clientWidth === lastWidth) return;
    lastWidth = element.clientWidth;
    onChange();
  });
  observer.observe(element);
  return () => observer.disconnect();
}

export function useAutosizeTextarea(ref: RefObject<HTMLTextAreaElement | null>, value: string): void {
  const fitRef = useRef<Fit | null>(null);
  const watchRef = useRef<{ element: HTMLTextAreaElement; stop: () => void } | null>(null);
  useLayoutEffect(() => {
    const element = ref.current;
    if (!element) return;
    if (watchRef.current?.element !== element) {
      watchRef.current?.stop();
      watchRef.current = { element, stop: watchWidth(element, () => (fitRef.current = fitHeight(element, element.value))) };
    }
    const last = fitRef.current;
    // Resetting the height lays out the whole column twice, so most keys must not get that far.
    if (last?.element === element && last.value !== "" && value !== "" && (last.smallest || onlyAdded(last.value, value)) && element.scrollHeight === last.content) {
      last.value = value;
      return;
    }
    fitRef.current = fitHeight(element, value);
  }, [ref, value]);
  useLayoutEffect(
    () => () => {
      watchRef.current?.stop();
      watchRef.current = null;
    },
    [],
  );
}
