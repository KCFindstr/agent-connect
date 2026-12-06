/** App update check store: persisted startup auto-check toggle, live check state, and validated release metadata. */
import type { UpdateCheckResult } from "@acr/shared-types";
import { create } from "zustand";

import { APP_INFO } from "../app/appInfo";
import type { DaemonClient } from "../services";
import { makeUnavailableUpdateResult, sanitizeUpdateCheckResult } from "../services";
import { getClient } from "./guild/support";

export const AUTO_UPDATE_STORAGE_KEY = "acr.updates.autoCheck";

export function parseAutoCheckPreference(raw: string | null): boolean {
  if (raw === "false" || raw === "0") return false;
  return true;
}

function loadAutoCheckPreference(): boolean {
  try {
    if (typeof window === "undefined") return true;
    return parseAutoCheckPreference(window.localStorage.getItem(AUTO_UPDATE_STORAGE_KEY));
  } catch {
    return true;
  }
}

function saveAutoCheckPreference(enabled: boolean): void {
  try {
    if (typeof window === "undefined") return;
    window.localStorage.setItem(AUTO_UPDATE_STORAGE_KEY, enabled ? "true" : "false");
  } catch {
    // Storage unavailable or write-denied: keep preference in memory for this session.
  }
}

export interface CheckUpdatesOptions {
  source?: "auto" | "manual";
  client?: Pick<DaemonClient, "checkForUpdates">;
}

export interface UpdateState {
  autoCheckEnabled: boolean;
  checking: boolean;
  result: UpdateCheckResult | null;
}

export interface UpdateActions {
  setAutoCheckEnabled: (enabled: boolean) => void;
  checkForUpdates: (options?: CheckUpdatesOptions) => Promise<UpdateCheckResult>;
  resetUpdateState: () => void;
}

export type UpdateStore = UpdateState & UpdateActions;

let inFlightCheck: Promise<UpdateCheckResult> | null = null;
let checkGeneration = 0;

export const useUpdateStore = create<UpdateStore>()((set) => ({
  autoCheckEnabled: loadAutoCheckPreference(),
  checking: false,
  result: null,

  setAutoCheckEnabled: (enabled) => {
    saveAutoCheckPreference(enabled);
    set({ autoCheckEnabled: enabled });
  },

  checkForUpdates: (options = {}) => {
    if (inFlightCheck) return inFlightCheck;

    const generation = ++checkGeneration;
    set({ checking: true });

    const run = (async (): Promise<UpdateCheckResult> => {
      try {
        const client = options.client ?? getClient();
        const raw = await client.checkForUpdates();
        const sanitized = sanitizeUpdateCheckResult(raw, APP_INFO.version);
        if (generation === checkGeneration) {
          set({ checking: false, result: sanitized });
        }
        return sanitized;
      } catch {
        const fallback = makeUnavailableUpdateResult(APP_INFO.version, "network");
        if (generation === checkGeneration) {
          set({ checking: false, result: fallback });
        }
        return fallback;
      } finally {
        if (generation === checkGeneration) {
          inFlightCheck = null;
        }
      }
    })();

    inFlightCheck = run;
    return run;
  },

  resetUpdateState: () => {
    checkGeneration += 1;
    inFlightCheck = null;
    set({
      autoCheckEnabled: true,
      checking: false,
      result: null,
    });
  },
}));
