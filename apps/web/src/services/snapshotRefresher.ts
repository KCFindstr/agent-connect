/**
 * Coalesced, generation- and epoch-fenced snapshot refresh (P1-15).
 *
 * Hydration, push events, and polling all funnel through one refresher: at most one request is in
 * flight and at most one more is queued, so a burst of events costs two fetches. Every request takes a
 * monotonic generation; a response is published only if no newer one was already published and its
 * `daemonEpoch` is not older than the newest epoch seen (from a snapshot or a Companion `hello`).
 */
import type { CampusSnapshot, DaemonEpoch } from "@acr/shared-types";

import { DaemonClientError } from "./errors";
import { nextSnapshotOrderSeq, tagSnapshotFetchStartedSeq } from "./snapshotOrder";

export interface EpochTagged {
  daemonEpoch: DaemonEpoch;
}

export type EpochComparison = "older" | "same" | "newer";

export interface SnapshotRefresherOptions<T extends EpochTagged = CampusSnapshot> {
  fetch: () => Promise<T>;
  publish: (snapshot: T) => void;
  onError?: (error: unknown) => void;
  /** Optional predicate selecting exact post-invalidation errors to preserve (e.g., triggering current-gen `401`). */
  shouldPreserveInvalidatedError?: (error: unknown) => boolean;
}

export interface SnapshotRefresher<T extends EpochTagged = CampusSnapshot> {
  /** Request a refresh (coalesced with any in-flight request). */
  refresh: () => void;
  /** Fetch now; resolves with the newest accepted snapshot (never an older one that lost the race). */
  fetchNow: () => Promise<T>;
  /**
   * Record an authoritative epoch (e.g. Companion `hello`).
   * Never lowers the accepted epoch floor: returns `"older"` when below the current floor, `"newer"`
   * when strictly advancing an established floor, or `"same"` otherwise.
   */
  noteEpoch: (epoch: DaemonEpoch) => EpochComparison;
  /**
   * Invalidate the current session/scope (on 401/unauthorized, reconnect, or new epoch): discards any
   * in-flight request from the prior scope so it can never publish or be joined by a rehydration fetch.
   */
  invalidate: (nextEpoch?: DaemonEpoch | null) => void;
  readonly epoch: DaemonEpoch | null;
  dispose: () => void;
}

export function createSnapshotRefresher<T extends EpochTagged = CampusSnapshot>({
  fetch,
  publish,
  onError,
  shouldPreserveInvalidatedError,
}: SnapshotRefresherOptions<T>): SnapshotRefresher<T> {
  let scopeGen = 0;
  let requestGen = 0;
  let appliedGen = 0;
  let epoch: DaemonEpoch | null = null;
  let latest: T | null = null;
  let inflightPromise: Promise<T> | null = null;
  let queued = false;
  let disposed = false;

  const accept = (scope: number, gen: number, snapshot: T): boolean => {
    if (disposed || scope !== scopeGen || gen <= appliedGen) return false;
    if (epoch !== null && snapshot.daemonEpoch < epoch) return false;
    appliedGen = gen;
    epoch = snapshot.daemonEpoch;
    latest = snapshot;
    return true;
  };

  const startFetch = (): Promise<T> => {
    if (inflightPromise) return inflightPromise;
    const myScope = scopeGen;
    requestGen += 1;
    const gen = requestGen;
    const fetchStartedSeq = nextSnapshotOrderSeq();
    const promise = fetch()
      .then(
        (snapshot) => {
          if (myScope !== scopeGen || disposed) {
            throw new DaemonClientError("CONFLICT", "Discarded snapshot from superseded session/scope");
          }
          // Reject below-floor epoch responses BEFORE any `latest` cache fallback (P2 #1).
          if (epoch !== null && snapshot.daemonEpoch < epoch) {
            throw new DaemonClientError(
              "CONFLICT",
              `Discarded stale snapshot epoch ${snapshot.daemonEpoch} (< ${epoch})`,
            );
          }
          if (accept(myScope, gen, snapshot)) {
            tagSnapshotFetchStartedSeq(snapshot, fetchStartedSeq);
            const rawCustoms = (snapshot as { customPersonas?: unknown }).customPersonas;
            if (Array.isArray(rawCustoms)) {
              tagSnapshotFetchStartedSeq(rawCustoms, fetchStartedSeq);
            }
            publish(snapshot);
            return snapshot;
          }
          if (latest !== null && (epoch === null || latest.daemonEpoch >= epoch)) {
            return latest;
          }
          throw new DaemonClientError("CONFLICT", "Discarded superseded snapshot response");
        },
        (error: unknown) => {
          // Fence post-invalidation fetch rejections to `CONFLICT`, preserving ONLY the exact triggering error (P2 #1).
          if (myScope !== scopeGen || disposed) {
            if (shouldPreserveInvalidatedError?.(error)) throw error;
            throw new DaemonClientError("CONFLICT", "Snapshot request failed after session/scope was superseded");
          }
          throw error;
        },
      )
      .finally(() => {
        if (inflightPromise === promise) inflightPromise = null;
        if (queued && !disposed && myScope === scopeGen) {
          queued = false;
          run();
        }
      });
    inflightPromise = promise;
    return promise;
  };

  const run = (): void => {
    const runScope = scopeGen;
    startFetch().catch((error: unknown) => {
      // Suppress error callbacks (e.g. `setState("reconnecting")`) for refreshes superseded by scope invalidation (P1 #3).
      if (!disposed && runScope === scopeGen) onError?.(error);
    });
  };

  const invalidate = (nextEpoch: DaemonEpoch | null = null): void => {
    scopeGen += 1;
    appliedGen = requestGen;
    epoch = nextEpoch;
    latest = null;
    inflightPromise = null;
    queued = false;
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
      if (epoch !== null && next < epoch) return "older";
      const newer = epoch !== null && next > epoch;
      epoch = next;
      return newer ? "newer" : "same";
    },
    invalidate,
    get epoch() {
      return epoch;
    },
    dispose: () => {
      disposed = true;
      invalidate(null);
    },
  };
}
