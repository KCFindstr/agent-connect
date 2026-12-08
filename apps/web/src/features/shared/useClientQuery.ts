/** Reads something from the daemon for one screen: reloads when the key, the connection or the daemon changes, and drops late answers. */
import { useCallback, useEffect, useRef, useState } from "react";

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
}

export function useClientQuery<T>(key: string, enabled: boolean, run: (client: DaemonClient) => Promise<T>): ClientQuery<T> {
  const sessionGen = useGuildStore((state) => state.sessionGen);
  const epoch = useGuildStore((state) => state.confirmedEpoch);
  const [tick, setTick] = useState(0);
  const [state, setState] = useState<{ scope: string; data: T | null; error: string | null; settled: boolean }>({ scope: "", data: null, error: null, settled: false });
  const runRef = useRef(run);
  useEffect(() => {
    runRef.current = run;
  });
  const scope = `${sessionGen}:${epoch ?? "-"}:${key}`;

  useEffect(() => {
    if (!enabled) return undefined;
    let cancelled = false;
    let pending: Promise<T>;
    try {
      pending = runRef.current(getClient());
    } catch (error) {
      pending = Promise.reject(error instanceof Error ? error : new Error(String(error)));
    }
    pending.then(
      (data) => {
        if (!cancelled) setState({ scope, data, error: null, settled: true });
      },
      (error: unknown) => {
        if (!cancelled) setState((previous) => ({ scope, data: previous.scope === scope ? previous.data : null, error: toDaemonClientError(error).message, settled: true }));
      },
    );
    return () => {
      cancelled = true;
    };
  }, [scope, enabled, tick]);

  const current = state.scope === scope;
  const reload = useCallback(() => setTick((value) => value + 1), []);
  useEffect(() => {
    if (!enabled) return undefined;
    return getClient().subscribe((event) => { if (event.kind === "desktop_resynced") reload(); });
  }, [scope, enabled, reload]);
  return {
    data: enabled && current ? state.data : null,
    loading: enabled && (!current || !state.settled),
    error: enabled && current ? state.error : null,
    reload,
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
