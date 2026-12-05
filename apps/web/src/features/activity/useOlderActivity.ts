/** Activity from before the live list: read page by page with the drawer's own filters. */
import type { ActivityWireEntry, ProjectId } from "@acr/shared-types";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";

import { useGuildStore } from "../../stores";
import { usePagedQuery } from "../shared/usePagedQuery";
import type { ActivityFilterKind } from "./activityUtils";
import { activityKindsOf, filterActivityEntries, searchActivityEntries, serverSearchWord, sortActivityNewestFirst } from "./activityUtils";

const PAGE = 100;
const SEARCH_PAUSE_MS = 350;
/** One click looks through at most this many pages for something new to show. */
const MAX_PAGES_PER_CLICK = 20;

export interface OlderActivityFilter {
  kind: ActivityFilterKind;
  projectId: ProjectId | "all";
  text: string;
  namesOf: (entry: ActivityWireEntry) => readonly string[];
  /** Every agent and project name, so words that only name one are not searched for in the stored text. */
  names: readonly string[];
}

export interface OlderActivity {
  /** Live and older entries that match, newest first. */
  entries: ActivityWireEntry[];
  /** Whether "Show older" has anything left to offer. */
  available: boolean;
  loading: boolean;
  error: string | null;
  showOlder: () => void;
}

export function useOlderActivity(open: boolean, live: readonly ActivityWireEntry[], visibleLive: readonly ActivityWireEntry[], filter: OlderActivityFilter): OlderActivity {
  const hydration = useGuildStore((state) => state.hydration);
  const [asked, setAsked] = useState(false);
  const [text, setText] = useState(filter.text);
  useEffect(() => {
    const timer = window.setTimeout(() => setText(filter.text), SEARCH_PAUSE_MS);
    return () => window.clearTimeout(timer);
  }, [filter.text]);
  useEffect(() => {
    if (!open) setAsked(false);
  }, [open]);

  const word = serverSearchWord(text, filter.names);
  const kinds = activityKindsOf(filter.kind);
  const supported = open && hydration === "ready";
  const key = `activity:${filter.kind}:${filter.projectId}:${word ?? ""}`;
  const pages = usePagedQuery<ActivityWireEntry>(key, supported && asked, (client, cursor) =>
    client.listActivityPage({
      ...(filter.projectId === "all" ? {} : { projectId: filter.projectId }),
      ...(kinds === null ? {} : { kinds: [...kinds] }),
      ...(word === null ? {} : { text: word }),
      limit: PAGE,
      ...(cursor === undefined ? {} : { cursor }),
    }),
  );

  const older = useMemo(() => {
    const known = new Set(live.map(({ id }) => id));
    const unseen = new Map(pages.items.filter(({ id }) => !known.has(id)).map((entry) => [entry.id, entry] as const));
    return searchActivityEntries(filterActivityEntries([...unseen.values()], filter.kind, filter.projectId), filter.text, filter.namesOf);
  }, [live, pages.items, filter.kind, filter.projectId, filter.text, filter.namesOf]);
  const entries = useMemo(() => (older.length === 0 ? [...visibleLive] : sortActivityNewestFirst([...visibleLive, ...older])), [visibleLive, older]);

  const wanted = useRef(0);
  const tries = useRef(0);
  const { hasMore, loading, loadMore, error } = pages;
  useEffect(() => {
    if (!asked || loading || error !== null || !hasMore || older.length >= wanted.current || tries.current >= MAX_PAGES_PER_CLICK) return;
    tries.current += 1;
    loadMore();
  }, [asked, loading, error, hasMore, older.length, loadMore]);

  const showOlder = useCallback(() => {
    wanted.current = older.length + 1;
    tries.current = 0;
    if (asked) loadMore();
    else setAsked(true);
  }, [asked, older.length, loadMore]);

  return { entries, available: supported && (!asked || hasMore), loading: supported && asked && loading, error: asked ? error : null, showOlder };
}
