/**
 * Coalesced, generation- and epoch-fenced snapshot refresh (P1-15).
 *
 * Hydration, push events, and polling all funnel through one refresher: at most one request is in
 * flight and at most one more is queued, so a burst of events costs two fetches. Every request takes a
 * monotonic generation; a response is published only if no newer one was already published and its
 * `daemonEpoch` is not older than the newest epoch seen (from a snapshot or a Companion `hello`).
 */
import type { CampusSnapshot, DaemonEpoch } from "@agc/shared-types";

export interface SnapshotRefresherOptions {
  fetch: () => Promise<CampusSnapshot>;
  publish: (snapshot: CampusSnapshot) => void;
  onError?: (error: unknown) => void;
}

export interface SnapshotRefresher {
  /** Request a refresh (coalesced with any in-flight request). */
  refresh: () => void;
  /** Fetch now; resolves with the newest accepted snapshot (never an older one that lost the race). */
  fetchNow: () => Promise<CampusSnapshot>;
  /** Record an authoritative epoch (e.g. Companion `hello`); older snapshots are dropped afterwards. */
  noteEpoch: (epoch: DaemonEpoch) => boolean;
  readonly epoch: DaemonEpoch | null;
  dispose: () => void;
}

export function createSnapshotRefresher({ fetch, publish, onError }: SnapshotRefresherOptions): SnapshotRefresher {
  let requestGen = 0;
  let appliedGen = 0;
  let epoch: DaemonEpoch | null = null;
  let latest: CampusSnapshot | null = null;
  let inflightPromise: Promise<CampusSnapshot> | null = null;
  let queued = false;
  let disposed = false;

  const accept = (gen: number, snapshot: CampusSnapshot): boolean => {
    if (disposed || gen <= appliedGen) return false;
    if (epoch !== null && snapshot.daemonEpoch < epoch) return false;
    appliedGen = gen;
    epoch = snapshot.daemonEpoch;
    latest = snapshot;
    return true;
  };

  const startFetch = (): Promise<CampusSnapshot> => {
    if (inflightPromise) return inflightPromise;
    requestGen += 1;
    const gen = requestGen;
    const promise = fetch()
      .then((snapshot) => {
        if (accept(gen, snapshot)) {
          publish(snapshot);
          return snapshot;
        }
        if (latest !== null && (epoch === null || latest.daemonEpoch >= epoch)) {
          return latest;
        }
        throw new Error(`Discarded stale snapshot epoch ${snapshot.daemonEpoch} (< ${epoch ?? 0})`);
      })
      .finally(() => {
        inflightPromise = null;
        if (queued && !disposed) {
          queued = false;
          run();
        }
      });
    inflightPromise = promise;
    return promise;
  };

  const run = (): void => {
    startFetch().catch((error: unknown) => {
      if (!disposed) onError?.(error);
    });
  };

  return {
    refresh: () => {
      if (disposed) return;
      if (inflightPromise) {
        queued = true;
        return;
      }
      run();
    },
    fetchNow: () => startFetch(),
    noteEpoch: (next) => {
      const changed = epoch !== null && next !== epoch;
      if (epoch === null || next > epoch) epoch = next;
      return changed;
    },
    get epoch() {
      return epoch;
    },
    dispose: () => {
      disposed = true;
      queued = false;
      inflightPromise = null;
    },
  };
}
