import type { RefObject } from "react";
import { useEffect } from "react";

/** Lets a plain mouse wheel scroll a one-row strip sideways; a strip that fits leaves the wheel alone. */
export function useWheelScrollX(ref: Readonly<RefObject<HTMLElement | null>>, enabled = true): void {
  useEffect(() => {
    const el = ref.current;
    if (!el || !enabled) return;
    const onWheel = (event: WheelEvent): void => {
      if (el.scrollWidth <= el.clientWidth) return;
      if (event.deltaY === 0 || Math.abs(event.deltaX) >= Math.abs(event.deltaY)) return;
      el.scrollLeft += event.deltaY;
      event.preventDefault();
    };
    el.addEventListener("wheel", onWheel, { passive: false });
    return () => el.removeEventListener("wheel", onWheel);
  }, [ref, enabled]);
}
