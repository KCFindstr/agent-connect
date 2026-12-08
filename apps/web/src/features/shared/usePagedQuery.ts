/** A list that loads page by page: starts over when the key, the connection or the daemon changes, and drops late answers. */
import type { HistoryPage } from "@acr/shared-types";
import { useCallback, useEffect, useRef, useState } from "react";

import type { DaemonClient } from "../../services";
import { toDaemonClientError } from "../../services";
import { useGuildStore } from "../../stores";
import { getClient } from "../../stores/guild/support";

export interface PagedQuery<T> {
  items: readonly T[];
  hasMore: boolean;
  incomplete: boolean;
  loading: boolean;
  error: string | null;
  loadMore: () => void;
  reload: () => void;
}

interface PageState<T> {
  scope: string;
  items: T[];
  cursor: string | null;
  incomplete: boolean;
  error: string | null;
  settled: boolean;
}

export function nextPageCursor(page: HistoryPage<unknown> & { incomplete?: boolean }): string | null {
  return page.items.length > 0 || page.incomplete === true ? page.nextCursor : null;
}

export function usePagedQuery<T>(key: string, enabled: boolean, read: (client: DaemonClient, cursor: string | undefined) => Promise<HistoryPage<T> & { incomplete?: boolean }>): PagedQuery<T> {
  const sessionGen = useGuildStore((state) => state.sessionGen);
  const epoch = useGuildStore((state) => state.confirmedEpoch);
  const [tick, setTick] = useState(0);
  const [loadingMore, setLoadingMore] = useState(false);
  const scope = `${sessionGen}:${epoch ?? "-"}:${key}`;
  const [state, setState] = useState<PageState<T>>({ scope: "", items: [], cursor: null, incomplete: false, error: null, settled: false });
  const readRef = useRef(read);
  const run = useRef(0);
  useEffect(() => {
    readRef.current = read;
  });

  const fetchPage = useCallback(
    async (cursor: string | undefined): Promise<void> => {
      const own = (run.current += 1);
      try {
        const page = await readRef.current(getClient(), cursor);
        if (own !== run.current) return;
        setState((previous) => ({
          scope,
          items: cursor === undefined || previous.scope !== scope ? page.items : [...previous.items, ...page.items],
          cursor: nextPageCursor(page),
          incomplete: page.incomplete === true,
          error: null,
          settled: true,
        }));
      } catch (error) {
        if (own !== run.current) return;
        setState((previous) => ({
          scope,
          items: previous.scope === scope ? previous.items : [],
          cursor: previous.scope === scope ? previous.cursor : null,
          incomplete: previous.scope === scope && previous.incomplete,
          error: toDaemonClientError(error).message,
          settled: true,
        }));
      }
    },
    [scope],
  );

  useEffect(() => {
    if (!enabled) return undefined;
    setLoadingMore(false);
    void fetchPage(undefined);
    return () => {
      run.current += 1;
    };
  }, [enabled, fetchPage, tick]);

  const current = state.scope === scope;
  const cursor = current ? state.cursor : null;
  const loadMore = useCallback(() => {
    if (cursor === null || loadingMore) return;
    setLoadingMore(true);
    void fetchPage(cursor).finally(() => setLoadingMore(false));
  }, [cursor, loadingMore, fetchPage]);
  const reload = useCallback(() => setTick((value) => value + 1), []);
  useEffect(() => {
    if (!enabled) return undefined;
    return getClient().subscribe((event) => { if (event.kind === "desktop_resynced") reload(); });
  }, [scope, enabled, reload]);

  return {
    items: enabled && current ? state.items : [],
    hasMore: enabled && cursor !== null,
    incomplete: enabled && current && state.incomplete,
    loading: enabled && (!current || !state.settled || loadingMore),
    error: enabled && current ? state.error : null,
    loadMore,
    reload,
  };
}
