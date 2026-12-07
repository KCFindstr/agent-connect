/** Measured content-box width of an element, kept current with a `ResizeObserver` (0 until first layout). */
import type { RefObject } from "react";
import { useLayoutEffect, useState } from "react";

export function useElementWidth(ref: RefObject<HTMLElement | null>): number {
  const [width, setWidth] = useState(0);
  useLayoutEffect(() => {
    const element = ref.current;
    if (!element) return undefined;
    const sync = (): void => setWidth(Math.round(element.getBoundingClientRect().width));
    sync();
    if (typeof ResizeObserver === "undefined") return undefined;
    const observer = new ResizeObserver(sync);
    observer.observe(element);
    return () => observer.disconnect();
  }, [ref]);
  return width;
}
