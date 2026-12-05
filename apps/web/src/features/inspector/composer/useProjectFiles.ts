/** Files of the agent's working folder that match what follows an @. */
import type { ProjectId, SearchProjectFilesResult, SeatId } from "@acr/shared-types";
import { useEffect, useState } from "react";

import { useGuildStore } from "../../../stores";
import { getClient } from "../../../stores/guild/support";
import { createProjectFileSearch } from "./projectFileSearch";

const MAX_FILES = 8;
const EMPTY_FILES: SearchProjectFilesResult = { items: [], truncated: false, indexing: false };

/** A null query means no mention is being typed. */
export function useProjectFiles(projectId: ProjectId | null, seatId: SeatId | null, query: string | null): SearchProjectFilesResult {
  const supported = useGuildStore((state) => state.capabilities.fileMentions);
  const session = useGuildStore((state) => `${state.sessionGen}:${state.confirmedEpoch ?? "-"}`);
  const key = JSON.stringify([session, projectId, seatId, query]);
  const [result, setResult] = useState<{ key: string; page: SearchProjectFilesResult } | null>(null);
  const [search] = useState(() => createProjectFileSearch((run, delay) => {
    const timer = window.setTimeout(run, delay);
    return () => window.clearTimeout(timer);
  }));
  useEffect(() => {
    if (!supported || projectId === null || query === null) return undefined;
    return search(
      () => getClient().searchProjectFiles({ projectId, ...(seatId === null ? {} : { seatId }), query, limit: MAX_FILES }),
      (page) => setResult({ key, page: page ?? EMPTY_FILES }),
    );
  }, [supported, projectId, seatId, query, key, search]);
  return supported && query !== null && result?.key === key ? result.page : EMPTY_FILES;
}
