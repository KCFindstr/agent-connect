/**
 * Swipe right on an empty field to take its suggestion. Fingers only: a mouse, a pen, a second finger, the
 * screen edges, vertical scrolling and long presses keep their usual meaning. The touch never becomes a tap,
 * so accepting does not open the on-screen keyboard.
 */
import type { RefObject } from "react";
import { useEffect } from "react";

import { useLatestRef } from "../../../ui";
import type { Swipe } from "./promptPrediction";
import { beginSwipe, moveSwipe, swipeAccepts } from "./promptPrediction";

/** `layer` gets `--pull` (0 to 1), `data-pulling` while the finger pulls, and `data-ready` once letting go accepts. */
export function useSwipeAccept(field: RefObject<HTMLElement | null>, layer: RefObject<HTMLElement | null>, onAccept: () => void): void {
  const accept = useLatestRef(onAccept);
  useEffect(() => {
    const host = field.current;
    const view = layer.current;
    if (!host || !view) return undefined;
    let swipe: Swipe | null = null;
    let pointerType = "";

    const end = (): void => {
      swipe = null;
      delete view.dataset.pulling;
      delete view.dataset.ready;
      view.style.removeProperty("--pull");
    };
    const onPointerDown = (event: PointerEvent): void => {
      pointerType = event.pointerType;
    };
    const onStart = (event: TouchEvent): void => {
      end();
      const touch = event.touches[0];
      if (!touch || event.touches.length > 1 || pointerType !== "touch") return;
      swipe = beginSwipe(touch.clientX, touch.clientY, event.timeStamp, window.innerWidth);
    };
    const onMove = (event: TouchEvent): void => {
      if (swipe === null) return;
      const touch = event.touches[0];
      swipe = touch && event.touches.length === 1 ? moveSwipe(swipe, touch.clientX, touch.clientY, event.timeStamp) : null;
      if (swipe === null) return end();
      if (!swipe.locked) return;
      if (event.cancelable) event.preventDefault();
      view.dataset.pulling = "";
      view.style.setProperty("--pull", swipe.progress.toFixed(3));
      if (swipeAccepts(swipe)) view.dataset.ready = "";
      else delete view.dataset.ready;
    };
    const onEnd = (event: TouchEvent): void => {
      const done = swipe;
      end();
      if (!done?.locked) return;
      if (event.cancelable) event.preventDefault();
      if (swipeAccepts(done)) accept.current();
    };

    const touchAction = host.style.touchAction;
    host.style.touchAction = "pan-y pinch-zoom";
    host.addEventListener("pointerdown", onPointerDown);
    host.addEventListener("touchstart", onStart, { passive: true });
    host.addEventListener("touchmove", onMove, { passive: false });
    host.addEventListener("touchend", onEnd, { passive: false });
    host.addEventListener("touchcancel", end);
    return () => {
      end();
      host.style.touchAction = touchAction;
      host.removeEventListener("pointerdown", onPointerDown);
      host.removeEventListener("touchstart", onStart);
      host.removeEventListener("touchmove", onMove);
      host.removeEventListener("touchend", onEnd);
      host.removeEventListener("touchcancel", end);
    };
  }, [field, layer, accept]);
}
