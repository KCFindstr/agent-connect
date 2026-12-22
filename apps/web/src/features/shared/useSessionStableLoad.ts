/**
 * Loads one piece of content for a viewer and keeps it across brief reconnects.
 *
 * Remote sessions drop and resume their socket now and then, which moves `sessionGen` twice without
 * changing anything on the daemon. A viewer that reloaded on each move would tear down a running HTML
 * frame, a playing video or a scroll position, so ready content lives until its key, its input or
 * `contentGen` (a real reset: another daemon run, another credential) changes. Only work that had not
 * finished is asked again once the connection is back.
 */
import type { RejectionCode } from "@acr/shared-types";
import { useEffect, useRef, useState } from "react";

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

/** The load to show: ready content survives a reconnect, a failure only counts for the connection it happened on. */
export function visibleStableLoad<T>(slot: Slot<T> | null, key: string | null, input: string | undefined, session: string): StableLoad<T> {
  if (slot === null || slot.key !== key || slot.input !== input) return LOADING;
  return slot.load.state === "ready" || slot.kept === true || slot.session === session ? slot.load : LOADING;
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
  const session = `${sessionGen}:${epoch ?? "-"}`;
  const [slot, setSlot] = useState<Slot<T> | null>(null);
  const heldRef = useRef<SettledLoad<T> | null>(null);
  const runRef = useRef(run);
  const disposeRef = useRef(dispose);
  const keepFailureRef = useRef(keepFailure);
  useEffect(() => {
    runRef.current = run;
    disposeRef.current = dispose;
    keepFailureRef.current = keepFailure;
  });

  useEffect(() => {
    // Between a drop and the next snapshot every request would be refused, so an unfinished load waits.
    if (scopedKey === null || epoch === null || heldRef.current !== null) return undefined;
    let alive = true;
    const settle = (load: SettledLoad<T>, kept: boolean): void => {
      if (kept) heldRef.current = load;
      setSlot({ key: scopedKey, input, session, load, kept });
    };
    let pending: Promise<T>;
    try {
      pending = runRef.current(getClient());
    } catch (error) {
      pending = Promise.reject(error instanceof Error ? error : new Error(String(error)));
    }
    pending.then(
      (value) => {
        if (!alive) {
          disposeRef.current?.(value);
          return;
        }
        settle({ state: "ready", value }, true);
      },
      (error: unknown) => {
        if (alive) settle({ state: "failed", error }, keepFailureRef.current?.(error) === true);
      },
    );
    return () => {
      alive = false;
    };
  }, [scopedKey, input, session, epoch]);

  // Released only with its key: cleanups run before the next load starts, so that load finds nothing held,
  // and a key that comes back later never shows the released value.
  useEffect(
    () => () => {
      const held = heldRef.current;
      heldRef.current = null;
      setSlot(null);
      if (held?.state === "ready") disposeRef.current?.(held.value);
    },
    [scopedKey, input],
  );

  return visibleStableLoad(slot, scopedKey, input, session);
}
