/**
 * Loads a daemon-served HTML frame again when a dropped connection kept it from starting.
 *
 * A frame that fails to load looks the same as a running one from outside, so the daemon injects a script
 * that reports in as soon as the document starts. After a reconnect only a frame that ended without
 * reporting is mounted again, once per reconnect. A running one is left alone, and one still on its way gets
 * time to arrive: the page itself does not travel over the connection that dropped.
 */
import type { RefObject } from "react";
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";

import { useGuildStore } from "../../stores";

export const ARTIFACT_READY_MESSAGE = "acr:artifact-ready";

/** How long a frame may take after a reconnect before its request counts as lost with the old network. */
const FRAME_ARRIVAL_MS = 10_000;
/** The report and the frame's `load` event travel separately, so the report may come second. */
const FRAME_REPORT_MS = 500;

export function isArtifactReadyMessage(data: unknown, token: string): boolean {
  return typeof data === "object" && data !== null && "type" in data && data.type === ARTIFACT_READY_MESSAGE && "token" in data && data.token === token;
}

/** Adds the token the frame reports back with; only the daemon's own frame route takes it. */
export function withReadyToken(src: string, token: string): string {
  return `${src}${src.includes("?") ? "&" : "?"}readyToken=${encodeURIComponent(token)}`;
}

/**
 * `src: null` for a frame that needs no connection (`srcDoc`, or the desktop app's own protocol). `renew`
 * gets a new address first, for one the daemon may have dropped in the meantime. `onLoad` goes on the frame;
 * `started` follows the page's own report, and is true from the start where nothing reports.
 */
export function useFrameRecovery(
  src: string | null,
  frameRef: RefObject<HTMLIFrameElement | null>,
  createToken: () => string,
  renew?: () => void,
): { src: string | null; attempt: number; started: boolean; onLoad: () => void } {
  const served = useGuildStore((state) => state.transportMode === "companion");
  const sessionGen = useGuildStore((state) => state.sessionGen);
  const connected = useGuildStore((state) => state.confirmedEpoch !== null);
  const active = served && src !== null;
  const createTokenRef = useRef(createToken);
  // One per address, so a report from the page before it never counts for the next.
  const token = useMemo(() => (active && src !== null ? createTokenRef.current() : null), [active, src]);
  const [attempt, setAttempt] = useState(0);
  const renewRef = useRef(renew);
  useEffect(() => {
    renewRef.current = renew;
  });
  const startedRef = useRef<{ frame: HTMLIFrameElement; token: string } | null>(null);
  const [startedSrc, setStartedSrc] = useState<string | null>(null);
  const [ended, setEnded] = useState<{ frame: HTMLIFrameElement | null; token: string } | null>(null);
  // Empty for a frame first shown while disconnected, so the reconnect checks that one too.
  const sessionRef = useRef(connected ? sessionGen : null);

  // Before paint, so a frame that starts at once still finds the listener.
  useLayoutEffect(() => {
    if (token === null) return undefined;
    const onMessage = (event: MessageEvent<unknown>): void => {
      const frame = frameRef.current;
      if (frame?.contentWindow && event.source === frame.contentWindow && isArtifactReadyMessage(event.data, token)) {
        startedRef.current = { frame, token };
        setStartedSrc(src);
      }
    };
    window.addEventListener("message", onMessage);
    return () => window.removeEventListener("message", onMessage);
  }, [token, frameRef, src]);

  useEffect(() => {
    if (!connected || token === null || sessionRef.current === sessionGen) return undefined;
    const frame = frameRef.current;
    const started = (): boolean => startedRef.current?.frame === frame && startedRef.current?.token === token;
    if (frame === null || started()) {
      sessionRef.current = sessionGen;
      return undefined;
    }
    const over = ended?.frame === frame && ended.token === token;
    const timer = setTimeout(() => {
      sessionRef.current = sessionGen;
      if (started() || frameRef.current !== frame) return;
      if (renewRef.current) renewRef.current();
      else setAttempt((value) => value + 1);
    }, over ? FRAME_REPORT_MS : FRAME_ARRIVAL_MS);
    return () => clearTimeout(timer);
  }, [connected, sessionGen, token, frameRef, ended]);

  const onLoad = useCallback(() => {
    if (token !== null) setEnded({ frame: frameRef.current, token });
  }, [token, frameRef]);

  return { src: src !== null && token !== null ? withReadyToken(src, token) : src, attempt, started: token === null || startedSrc === src, onLoad };
}
