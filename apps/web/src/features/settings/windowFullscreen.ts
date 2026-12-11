/**
 * Desktop native fullscreen state and OS-event synchronization for the Tauri main window.
 * Keeps Settings UI and shortcuts in lockstep whether fullscreen changes via Settings, keyboard
 * shortcuts (F11 / Ctrl+Cmd+F), or OS window controls.
 */
import { useEffect } from "react";
import { create } from "zustand";

import { listenTauriEvent } from "../../services/tauriBridge";
import { isRecord } from "../../services/wireGuards";
import { useGuildStore } from "../../stores";
import { getClient, reportError } from "../../stores/guild/support";

export const WINDOW_FULLSCREEN_EVENT = "acr://window-fullscreen";

/** Runtime-validated parser for `acr://window-fullscreen` payloads (zero type assertions). */
export function parseWindowFullscreenPayload(payload: unknown): boolean | null {
  if (typeof payload === "boolean") return payload;
  if (isRecord(payload) && typeof payload.fullscreen === "boolean") return payload.fullscreen;
  return null;
}

export interface WindowFullscreenClient {
  getWindowFullscreen(): Promise<boolean>;
  setWindowFullscreen(fullscreen: boolean): Promise<boolean>;
}

export interface WindowFullscreenState {
  fullscreen: boolean;
  pending: boolean;
  applyExternal: (fullscreen: boolean) => void;
  refresh: (clientOverride?: WindowFullscreenClient) => Promise<boolean>;
  setFullscreen: (next: boolean, clientOverride?: WindowFullscreenClient) => Promise<boolean>;
  toggle: (clientOverride?: WindowFullscreenClient) => Promise<boolean>;
  reset: () => void;
}

function resolveClient(override?: WindowFullscreenClient): WindowFullscreenClient | null {
  if (override) return override;
  if (!useGuildStore.getState().capabilities.windowFullscreen) return null;
  try {
    return getClient();
  } catch {
    return null;
  }
}

export const useWindowFullscreenStore = create<WindowFullscreenState>()((set, get) => ({
  fullscreen: false,
  pending: false,
  applyExternal: (fullscreen) => set({ fullscreen }),
  refresh: async (clientOverride) => {
    const client = resolveClient(clientOverride);
    if (!client) {
      set({ fullscreen: false, pending: false });
      return false;
    }
    try {
      const actual = await client.getWindowFullscreen();
      set({ fullscreen: actual });
      return actual;
    } catch {
      return get().fullscreen;
    }
  },
  setFullscreen: async (next, clientOverride) => {
    const client = resolveClient(clientOverride);
    if (!client) return false;
    if (get().pending) return get().fullscreen;
    set({ pending: true });
    try {
      const actual = await client.setWindowFullscreen(next);
      set({ fullscreen: actual, pending: false });
      return actual;
    } catch (error) {
      set({ pending: false });
      reportError(error);
      try {
        const synced = await client.getWindowFullscreen();
        set({ fullscreen: synced });
        return synced;
      } catch {
        return get().fullscreen;
      }
    }
  },
  toggle: async (clientOverride) => get().setFullscreen(!get().fullscreen, clientOverride),
  reset: () => set({ fullscreen: false, pending: false }),
}));

/** Hydrates desktop fullscreen state and tracks external OS fullscreen transitions. */
export function useWindowFullscreen(): void {
  const supported = useGuildStore((state) => state.capabilities.windowFullscreen);

  useEffect(() => {
    const store = useWindowFullscreenStore.getState();
    if (!supported) {
      store.reset();
      return undefined;
    }

    let disposed = false;
    let unlisten: (() => void) | null = null;
    let resizeFallbackAttached = false;

    const syncNow = (): void => {
      if (disposed) return;
      void useWindowFullscreenStore.getState().refresh();
    };

    syncNow();
    window.addEventListener("focus", syncNow);
    document.addEventListener("fullscreenchange", syncNow);

    void listenTauriEvent<unknown>(WINDOW_FULLSCREEN_EVENT, (payload) => {
      if (disposed) return;
      const next = parseWindowFullscreenPayload(payload);
      if (next !== null) useWindowFullscreenStore.getState().applyExternal(next);
    }).then((stop) => {
      if (disposed) {
        stop?.();
        return;
      }
      if (stop) {
        unlisten = stop;
        return;
      }
      resizeFallbackAttached = true;
      window.addEventListener("resize", syncNow);
    });

    return () => {
      disposed = true;
      window.removeEventListener("focus", syncNow);
      document.removeEventListener("fullscreenchange", syncNow);
      if (resizeFallbackAttached) window.removeEventListener("resize", syncNow);
      unlisten?.();
    };
  }, [supported]);
}
