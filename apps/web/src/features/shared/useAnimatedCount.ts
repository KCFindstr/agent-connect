import { useEffect, useRef, useState } from "react";

import { useReducedMotion } from "../../hooks";

const COUNT_TWEEN_MS = 600;

/** `target`, counted up or down over a short ease-out when it changes (instant with Reduce Motion). */
export function useAnimatedCount(target: number): number {
  const reducedMotion = useReducedMotion();
  const [shown, setShown] = useState(target);
  const shownRef = useRef(target);

  useEffect(() => {
    const from = shownRef.current;
    if (reducedMotion || from === target || typeof requestAnimationFrame === "undefined") {
      shownRef.current = target;
      setShown(target);
      return undefined;
    }
    const start = performance.now();
    let frame = 0;
    const step = (now: number): void => {
      const progress = Math.min(1, (now - start) / COUNT_TWEEN_MS);
      const eased = 1 - (1 - progress) ** 3;
      const value = Math.round(from + (target - from) * eased);
      shownRef.current = value;
      setShown(value);
      if (progress < 1) frame = requestAnimationFrame(step);
    };
    frame = requestAnimationFrame(step);
    return () => cancelAnimationFrame(frame);
  }, [target, reducedMotion]);

  return shown;
}
