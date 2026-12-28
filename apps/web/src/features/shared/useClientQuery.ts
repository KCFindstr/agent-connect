/**
 * Reads something from the daemon for one screen: reloads when the key, the connection or the daemon
 * changes, and drops late answers. A brief reconnect to the same daemon asks again in the background, so
 * what is on screen stays there until the new answer arrives.
 */
import { useCallback, useEffect, useRef, useState } from "react";

import { useViewResource } from "../../ui/lib/RetainedView";
import type { DaemonClient } from "../../services";
import { toDaemonClientError } from "../../services";
import { useGuildStore } from "../../stores";
import { getClient } from "../../stores/guild/support";

export interface ClientQuery<T> {
  data: T | null;
  loading: boolean;
  /** Plain message of the last failure, cleared by the next success. */
  error: string | null;
  reload: () => void;
  /** Reload asked for by the user; `refreshes` counts the ones that were answered on the connection they were asked on. */
  refresh: () => void;
  refreshes: number;
}

export function useClientQuery<T>(key: string, enabled: boolean, run: (client: DaemonClient) => Promise<T>, options?: { retainOnHide: boolean }): ClientQuery<T> {
  const sessionGen = useGuildStore((state) => state.sessionGen);
  const contentGen = useGuildStore((state) => state.contentGen);
  const epoch = useGuildStore((state) => state.confirmedEpoch);
  const [tick, setTick] = useState(0);
  const [asked, setAsked] = useState<{ id: number; scope: string }>({ id: 0, scope: "" });
  const answeredRef = useRef(0);
  const [state, setState] = useState<{ scope: string; content: string; data: T | null; error: string | null; refreshes: number }>({ scope: "", content: "", data: null, error: null, refreshes: 0 });
  const runRef = useRef(run);
  useEffect(() => {
    runRef.current = run;
  });
  const scope = `${sessionGen}:${epoch ?? "-"}:${key}`;
  const content = `${contentGen}:${key}`;
  const held = state.content === content && state.data !== null;
  // Disconnected with something to show: the request would only be refused, and the next epoch asks again.
  const waiting = held && epoch === null;

  useViewResource(() => {
    if (!enabled || waiting) return undefined;
    let cancelled = false;
    const manual = asked.scope === scope && asked.id !== answeredRef.current;
    let pending: Promise<T>;
    try {
      pending = runRef.current(getClient());
    } catch (error) {
      pending = Promise.reject(error instanceof Error ? error : new Error(String(error)));
    }
    pending.then(
      (data) => {
        if (cancelled) return;
        answeredRef.current = asked.id;
        setState((previous) => ({ scope, content, data, error: null, refreshes: previous.refreshes + (manual ? 1 : 0) }));
      },
      (error: unknown) => {
        if (cancelled) return;
        answeredRef.current = asked.id;
        setState((previous) => ({ ...previous, scope, content, data: previous.content === content ? previous.data : null, error: toDaemonClientError(error).message }));
      },
    );
    return () => {
      cancelled = true;
    };
  }, [scope, content, enabled, waiting, tick, asked], options?.retainOnHide ?? false);

  const current = state.scope === scope;
  const reload = useCallback(() => setTick((value) => value + 1), []);
  const refresh = useCallback(() => setAsked((previous) => ({ id: previous.id + 1, scope })), [scope]);
  useEffect(() => {
    if (!enabled) return undefined;
    return getClient().subscribe((event) => { if (event.kind === "desktop_resynced") reload(); });
  }, [scope, enabled, reload]);
  return {
    data: enabled && held ? state.data : null,
    loading: enabled && !current && !held,
    error: enabled && current ? state.error : null,
    reload,
    refresh,
    refreshes: state.refreshes,
  };
}

/** Asks again when `signal` changes, for example when a new turn has been recorded. */
export function useReloadOn(signal: string, reload: () => void): void {
  const seen = useRef(signal);
  useEffect(() => {
    if (seen.current === signal) return;
    seen.current = signal;
    reload();
  }, [signal, reload]);
}
