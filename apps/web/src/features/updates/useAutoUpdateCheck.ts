/** Schedules quiet startup + configurable periodic update checks and streams native background download progress events. */
import type { UpdateDownloadProgress } from "@acr/shared-types";
import { useEffect, useRef } from "react";

import { listenTauriEvent } from "../../services/tauriBridge";
import { useGuildStore, useUpdateStore } from "../../stores";

const STARTUP_CHECK_DELAY_MS = 2500;
const DEMO_PREVIEW_DELAY_MS = 200;
const MS_PER_HOUR = 60 * 60 * 1000;
const UPDATE_PROGRESS_EVENT = "acr://update-progress";

export function useAutoUpdateCheck(): void {
  const autoCheckEnabled = useUpdateStore((state) => state.autoCheckEnabled);
  const checkIntervalHours = useUpdateStore((state) => state.checkIntervalHours);
  const checkForUpdates = useUpdateStore((state) => state.checkForUpdates);
  const applyDownloadProgress = useUpdateStore((state) => state.applyDownloadProgress);
  const canCheckUpdates = useGuildStore((state) => state.capabilities.appUpdates);
  const connectionState = useGuildStore((state) => state.connectionState);
  const transportMode = useGuildStore((state) => state.transportMode);
  const sessionGen = useGuildStore((state) => state.sessionGen);
  const checkedSessionRef = useRef<string | null>(null);

  useEffect(() => {
    if (transportMode !== "tauri") return undefined;
    let disposed = false;
    let unlisten: (() => void) | null = null;
    void listenTauriEvent<UpdateDownloadProgress>(UPDATE_PROGRESS_EVENT, (payload) => {
      if (!disposed) applyDownloadProgress(payload);
    }).then((stop) => {
      if (disposed) {
        stop?.();
      } else {
        unlisten = stop;
      }
    });
    return () => {
      disposed = true;
      unlisten?.();
    };
  }, [transportMode, applyDownloadProgress]);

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

  useEffect(() => {
    if (!autoCheckEnabled || !canCheckUpdates || connectionState !== "connected" || checkIntervalHours <= 0) {
      return undefined;
    }

    const intervalMs = checkIntervalHours * MS_PER_HOUR;
    const timer = window.setInterval(() => {
      const { downloadPhase } = useUpdateStore.getState();
      if (downloadPhase === "downloading" || downloadPhase === "installing") return;
      void checkForUpdates({ source: "auto" });
    }, intervalMs);

    return () => {
      window.clearInterval(timer);
    };
  }, [autoCheckEnabled, checkIntervalHours, canCheckUpdates, connectionState, checkForUpdates]);
}
