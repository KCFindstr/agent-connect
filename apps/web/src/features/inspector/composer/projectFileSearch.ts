import type { SearchProjectFilesResult } from "@acr/shared-types";

export type ProjectFile = SearchProjectFilesResult["items"][number];

const DEBOUNCE_MS = 150;

/** Delay searches while typing, allow one in flight, and publish only the most recent answer. */
export function createProjectFileSearch(
  schedule: (run: () => void, delay: number) => () => void,
) {
  let inFlight: Promise<void> | null = null;

  return (read: () => Promise<SearchProjectFilesResult>, publish: (page: SearchProjectFilesResult | null) => void): (() => void) => {
    let cancelled = false;
    const clear = schedule(() => {
      const search = async (): Promise<void> => {
        while (inFlight !== null && !cancelled) await inFlight;
        if (cancelled) return;
        inFlight = Promise.resolve().then(read).then(
          (page) => { if (!cancelled) publish(page); },
          () => { if (!cancelled) publish(null); },
        ).finally(() => { inFlight = null; });
      };
      void search();
    }, DEBOUNCE_MS);
    return () => {
      cancelled = true;
      clear();
    };
  };
}
