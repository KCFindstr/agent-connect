import { type DependencyList, useLayoutEffect, useRef } from "react";

/** A user action is consumed once, even if Activity reconnects layout effects.
 * Use normal effects for resources, subscriptions and anything requiring cleanup. */
export function useViewAction(run: () => void, key: DependencyList): void {
  const applied = useRef<DependencyList | null>(null);
  useLayoutEffect(() => {
    const previous = applied.current;
    if (previous && key.length === previous.length && key.every((value, i) => Object.is(value, previous[i]))) return;
    applied.current = key;
    run();
  }, key);
}
