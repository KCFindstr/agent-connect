/**
 * Loads one piece of content for a viewer and keeps it across brief reconnects.
 *
 * Remote sessions drop and resume their socket now and then, which moves `sessionGen` twice without
 * changing anything on the daemon. A viewer that reloaded on each move would tear down a running HTML
 * frame, a playing video or a scroll position, so ready content lives until its key, its input or
 * `contentGen` (a real reset: another daemon run, another credential) changes. A request under way goes on
 * through a drop as well, since restarting it each time would keep a large file from ever arriving over an
 * unsteady link; only one that failed with the connection is asked again.
 */
import type { RejectionCode } from "@acr/shared-types";
import { useEffect, useRef, useState } from "react";

import { useViewResource } from "../../ui/lib/RetainedView";
import type { DaemonClient } from "../../services";
import { toDaemonClientError } from "../../services";
import { useGuildStore } from "../../stores";
import { getClient } from "../../stores/guild/support";

export type StableLoad<T> =
  | { state: "loading" }
  | { state: "ready"; value: T }
  | { state: "failed"; error: unknown };

type SettledLoad<T> = Exclude<StableLoad<T>, { state: "loading" }>;

const CONNECTION_CODES: ReadonlySet<RejectionCode> = new Set(["SERVICE_UNAVAILABLE", "CONFLICT", "UNAUTHORIZED"]);

/** The request itself was turned down, so asking again on another connection changes nothing. */
export function isRefusal(error: unknown): boolean {
  return !CONNECTION_CODES.has(toDaemonClientError(error).code);
}

export interface StableLoadOptions<T> {
  /** Large input the content is made from (an HTML document): a change loads again, compared by value. */
  input?: string;
  /** Releases a value that is no longer shown (object URLs). */
  dispose?: (value: T) => void;
  /** Failures to settle on because something stands in for the content, which a retry would replace. */
  keepFailure?: (error: unknown) => boolean;
}

interface Slot<T> {
  key: string;
  input: string | undefined;
  /** The connection a failure belongs to; a new one gets a new try, unless the failure is kept. */
  session: string;
  load: SettledLoad<T>;
  kept?: boolean;
}

const LOADING: StableLoad<never> = Object.freeze({ state: "loading" });
const DISCONNECTED = "-";

/** Names one connection; `epoch` is null between a drop and the next snapshot. */
export function stableLoadSession(sessionGen: number, epoch: number | null): string {
  return `${sessionGen}:${epoch ?? DISCONNECTED}`;
}

/** The load to show: ready content survives a reconnect, a failure only counts for the connection it happened on. */
export function visibleStableLoad<T>(slot: Slot<T> | null, key: string | null, input: string | undefined, session: string): StableLoad<T> {
  if (slot === null || slot.key !== key || slot.input !== input) return LOADING;
  const { load, kept } = slot;
  if (load.state === "ready" || kept === true) return load;
  // Lost with the connection, so the reconnect asks again: still loading, not failed.
  if (session.endsWith(`:${DISCONNECTED}`) && !isRefusal(load.error)) return LOADING;
  return slot.session === session ? load : LOADING;
}

/** `key: null` loads nothing. The key names what is loaded; the session is added here. */
export function useSessionStableLoad<T>(
  key: string | null,
  run: (client: DaemonClient) => Promise<T>,
  { input, dispose, keepFailure }: StableLoadOptions<T> = {},
): StableLoad<T> {
  const contentGen = useGuildStore((state) => state.contentGen);
  const sessionGen = useGuildStore((state) => state.sessionGen);
  const epoch = useGuildStore((state) => state.confirmedEpoch);
  const scopedKey = key === null ? null : `${contentGen}\0${key}`;
  const session = stableLoadSession(sessionGen, epoch);
  const [slot, setSlot] = useState<Slot<T> | null>(null);
  const [retry, setRetry] = useState(0);
  const heldRef = useRef<SettledLoad<T> | null>(null);
  const flightRef = useRef<{ alive: boolean } | null>(null);
  const sessionRef = useRef(session);
  const runRef = useRef(run);
  const disposeRef = useRef(dispose);
  const keepFailureRef = useRef(keepFailure);
  useEffect(() => {
    sessionRef.current = session;
    runRef.current = run;
    disposeRef.current = dispose;
    keepFailureRef.current = keepFailure;
  });

  // Dropped only with its key: cleanups run before the next load starts, so that load finds nothing held or
  // under way, and a key that comes back later never shows the released value.
  useViewResource(
    () => () => {
      if (flightRef.current) flightRef.current.alive = false;
      flightRef.current = null;
      const held = heldRef.current;
      heldRef.current = null;
      setSlot(null);
      if (held?.state === "ready") disposeRef.current?.(held.value);
    },
    [scopedKey, input],
  );

  useEffect(() => {
    if (scopedKey === null || heldRef.current !== null || flightRef.current !== null) return;
    const flight = { alive: true };
    flightRef.current = flight;
    const settle = (load: SettledLoad<T>, kept: boolean): void => {
      if (kept) heldRef.current = load;
      setSlot({ key: scopedKey, input, session: sessionRef.current, load, kept });
    };
    let pending: Promise<T>;
    try {
      pending = runRef.current(getClient());
    } catch (error) {
      pending = Promise.reject(error instanceof Error ? error : new Error(String(error)));
    }
    pending.then(
      (value) => {
        if (!flight.alive) {
          disposeRef.current?.(value);
          return;
        }
        flightRef.current = null;
        settle({ state: "ready", value }, true);
      },
      (error: unknown) => {
        if (!flight.alive) return;
        flightRef.current = null;
        const kept = keepFailureRef.current?.(error) === true;
        // The connection it was sent on is gone and the next one is already here, so no change is left to wait for.
        if (!kept && !isRefusal(error) && sessionRef.current !== session) setRetry((count) => count + 1);
        else settle({ state: "failed", error }, kept);
      },
    );
  }, [scopedKey, input, session, retry]);

  return visibleStableLoad(slot, scopedKey, input, session);
}
