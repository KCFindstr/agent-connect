/** Schedules one quiet background update check shortly after the app connects. */
import { useEffect, useRef } from "react";

import { useGuildStore, useUpdateStore } from "../../stores";

const STARTUP_CHECK_DELAY_MS = 2500;
const DEMO_PREVIEW_DELAY_MS = 200;

export function useAutoUpdateCheck(): void {
  const autoCheckEnabled = useUpdateStore((state) => state.autoCheckEnabled);
  const checkForUpdates = useUpdateStore((state) => state.checkForUpdates);
  const canCheckUpdates = useGuildStore((state) => state.capabilities.appUpdates);
  const connectionState = useGuildStore((state) => state.connectionState);
  const transportMode = useGuildStore((state) => state.transportMode);
  const sessionGen = useGuildStore((state) => state.sessionGen);
  const checkedSessionRef = useRef<string | null>(null);

  useEffect(() => {
    if (!autoCheckEnabled || !canCheckUpdates || connectionState !== "connected") return undefined;

    const sessionKey = `${transportMode}:${sessionGen}`;
    if (checkedSessionRef.current === sessionKey) return undefined;

    const isDemoPreview =
      transportMode === "demo" &&
      typeof window !== "undefined" &&
      new URLSearchParams(window.location.search).get("demoUpdate") === "1";
    const delayMs = isDemoPreview ? DEMO_PREVIEW_DELAY_MS : STARTUP_CHECK_DELAY_MS;

    const timer = window.setTimeout(() => {
      checkedSessionRef.current = sessionKey;
      void checkForUpdates({ source: "auto" });
    }, delayMs);

    return () => {
      window.clearTimeout(timer);
    };
  }, [autoCheckEnabled, canCheckUpdates, connectionState, transportMode, sessionGen, checkForUpdates]);
}
