import type { DependencyList, EffectCallback, ReactElement, ReactNode } from "react";
import { Activity, createContext, useContext, useEffect, useLayoutEffect, useMemo, useState } from "react";

/** Only resources whose owner is the open view (not its visibility) opt in to this lifetime. */
class ViewResources {
  hidden = false;
  parked = new Map<object, { setup: EffectCallback; dispose: ReturnType<EffectCallback> }>();

  release(): void {
    for (const { dispose } of this.parked.values()) dispose?.();
    this.parked.clear();
  }
}

const Resources = createContext<ViewResources | null>(null);

/** Activity disconnects subscriptions, timers, observers and global handlers while preserving DOM/state. */
export function RetainedView({ visible, children }: { visible: boolean; children: ReactNode }): ReactElement {
  const [resources] = useState(() => new ViewResources());
  useLayoutEffect(() => {
    // Runs before the passive effects inside Activity disconnect.
    resources.hidden = !visible;
  }, [resources, visible]);
  useEffect(() => {
    // Children reconnect first. Release anything they no longer own (changed key or removed child).
    if (visible) resources.release();
  }, [resources, visible]);
  useEffect(() => () => resources.release(), [resources]);
  return (
    <Resources.Provider value={resources}>
      <Activity mode={visible ? "visible" : "hidden"}>{children}</Activity>
    </Resources.Provider>
  );
}

/**
 * Like useEffect, but retain the same load or blob URL across a hidden interval. A different
 * dependency list gets a new owner. Outside a retained view, cleanup follows normal React rules.
 * Do not use for subscriptions, focus, events or polling.
 */
export function useViewResource(setup: EffectCallback, deps: DependencyList, retain = true): void {
  const context = useContext(Resources);
  const resources = retain ? context : null;
  const [owner] = useState(() => ({}));
  const acquire = useMemo(() => setup, deps);
  useEffect(() => {
    const parked = resources?.parked;
    const saved = parked?.get(owner);
    parked?.delete(owner);
    if (saved && saved.setup !== acquire) saved.dispose?.();
    const dispose = saved?.setup === acquire ? saved.dispose : acquire();
    return () => {
      if (!resources) return dispose?.();
      const entry = { setup: acquire, dispose };
      resources.parked.set(owner, entry);
      // StrictMode immediately disconnects and reconnects effects on reveal. Give that commit
      // a chance to reclaim this exact resource before treating the cleanup as a real removal.
      if (!resources.hidden) queueMicrotask(() => {
        if (resources.parked.get(owner) === entry) {
          resources.parked.delete(owner);
          dispose?.();
        }
      });
    };
  }, [owner, resources, acquire]);
}
