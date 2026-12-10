/** App update store: startup + periodic auto-check, background auto-download toggle, live progress, and safe restart install. */
import type { UpdateCheckResult, UpdateDownloadProgress, UpdateUnavailableReason } from "@acr/shared-types";
import { create } from "zustand";

import { APP_INFO } from "../app/appInfo";
import type { DaemonClient } from "../services";
import { makeUnavailableUpdateResult, sanitizeUpdateCheckResult } from "../services";
import { getClient } from "./guild/support";

export const AUTO_UPDATE_STORAGE_KEY = "acr.updates.autoCheck";
export const AUTO_DOWNLOAD_STORAGE_KEY = "acr.updates.autoDownload";
export const CHECK_INTERVAL_STORAGE_KEY = "acr.updates.checkIntervalHours";

export type UpdateCheckIntervalHours = 0 | 6 | 12 | 24;
export const DEFAULT_CHECK_INTERVAL_HOURS: UpdateCheckIntervalHours = 6;
export const CHECK_INTERVAL_OPTIONS: readonly UpdateCheckIntervalHours[] = [0, 6, 12, 24];

export function parseAutoCheckPreference(raw: string | null): boolean {
  if (raw === "false" || raw === "0") return false;
  return true;
}

export function parseAutoDownloadPreference(raw: string | null): boolean {
  if (raw === "false" || raw === "0") return false;
  return true;
}

export function parseCheckIntervalHours(raw: string | null): UpdateCheckIntervalHours {
  if (raw === "0") return 0;
  if (raw === "6") return 6;
  if (raw === "12") return 12;
  if (raw === "24") return 24;
  return DEFAULT_CHECK_INTERVAL_HOURS;
}

function loadBoolPreference(key: string, parser: (raw: string | null) => boolean): boolean {
  try {
    if (typeof window === "undefined") return true;
    return parser(window.localStorage.getItem(key));
  } catch {
    return true;
  }
}

function saveBoolPreference(key: string, enabled: boolean): void {
  try {
    if (typeof window === "undefined") return;
    window.localStorage.setItem(key, enabled ? "true" : "false");
  } catch {
    // Storage unavailable or write-denied: keep preference in memory for this session.
  }
}

function loadIntervalPreference(): UpdateCheckIntervalHours {
  try {
    if (typeof window === "undefined") return DEFAULT_CHECK_INTERVAL_HOURS;
    return parseCheckIntervalHours(window.localStorage.getItem(CHECK_INTERVAL_STORAGE_KEY));
  } catch {
    return DEFAULT_CHECK_INTERVAL_HOURS;
  }
}

function saveIntervalPreference(hours: UpdateCheckIntervalHours): void {
  try {
    if (typeof window === "undefined") return;
    window.localStorage.setItem(CHECK_INTERVAL_STORAGE_KEY, String(hours));
  } catch {
    // Storage unavailable or write-denied: keep preference in memory for this session.
  }
}

export type UpdateInstallPhase = "idle" | "downloading" | "ready" | "installing" | "error";

export interface CheckUpdatesOptions {
  source?: "auto" | "manual";
  client?: Pick<DaemonClient, "checkForUpdates"> & Partial<Pick<DaemonClient, "downloadUpdate">>;
}

export interface DownloadUpdateOptions {
  client?: Pick<DaemonClient, "downloadUpdate">;
}

export interface InstallUpdateOptions {
  client?: Pick<DaemonClient, "installUpdate">;
}

export interface UpdateState {
  autoCheckEnabled: boolean;
  autoDownloadEnabled: boolean;
  checkIntervalHours: UpdateCheckIntervalHours;
  checking: boolean;
  result: UpdateCheckResult | null;
  downloadPhase: UpdateInstallPhase;
  downloadedVersion: string | null;
  downloadedBytes: number;
  totalBytes: number | null;
  downloadError: string | null;
  recheckError: UpdateUnavailableReason | null;
}

export interface UpdateActions {
  setAutoCheckEnabled: (enabled: boolean) => void;
  setAutoDownloadEnabled: (enabled: boolean) => void;
  setCheckIntervalHours: (hours: UpdateCheckIntervalHours) => void;
  applyDownloadProgress: (progress: UpdateDownloadProgress) => void;
  checkForUpdates: (options?: CheckUpdatesOptions) => Promise<UpdateCheckResult>;
  downloadUpdate: (options?: DownloadUpdateOptions) => Promise<UpdateDownloadProgress | null>;
  installUpdate: (options?: InstallUpdateOptions) => Promise<boolean>;
  resetUpdateState: () => void;
}

export type UpdateStore = UpdateState & UpdateActions;

let inFlightCheck: Promise<UpdateCheckResult> | null = null;
let inFlightDownload: Promise<UpdateDownloadProgress | null> | null = null;
let checkGeneration = 0;

export const useUpdateStore = create<UpdateStore>()((set, get) => ({
  autoCheckEnabled: loadBoolPreference(AUTO_UPDATE_STORAGE_KEY, parseAutoCheckPreference),
  autoDownloadEnabled: loadBoolPreference(AUTO_DOWNLOAD_STORAGE_KEY, parseAutoDownloadPreference),
  checkIntervalHours: loadIntervalPreference(),
  checking: false,
  result: null,
  downloadPhase: "idle",
  downloadedVersion: null,
  downloadedBytes: 0,
  totalBytes: null,
  downloadError: null,
  recheckError: null,

  setAutoCheckEnabled: (enabled) => {
    saveBoolPreference(AUTO_UPDATE_STORAGE_KEY, enabled);
    set({ autoCheckEnabled: enabled });
  },

  setAutoDownloadEnabled: (enabled) => {
    saveBoolPreference(AUTO_DOWNLOAD_STORAGE_KEY, enabled);
    set({ autoDownloadEnabled: enabled });
  },

  setCheckIntervalHours: (hours) => {
    const normalized = parseCheckIntervalHours(String(hours));
    saveIntervalPreference(normalized);
    set({ checkIntervalHours: normalized });
  },

  applyDownloadProgress: (progress) => {
    if (!progress || typeof progress.version !== "string") return;
    if (progress.phase === "downloading") {
      set({
        downloadPhase: "downloading",
        downloadedVersion: progress.version,
        downloadedBytes: Math.max(0, progress.downloadedBytes ?? 0),
        totalBytes: typeof progress.totalBytes === "number" ? progress.totalBytes : null,
        downloadError: null,
      });
    } else if (progress.phase === "ready") {
      set({
        downloadPhase: "ready",
        downloadedVersion: progress.version,
        downloadedBytes: Math.max(0, progress.downloadedBytes ?? 0),
        totalBytes: typeof progress.totalBytes === "number" ? progress.totalBytes : Math.max(0, progress.downloadedBytes ?? 0),
        downloadError: null,
      });
    } else if (progress.phase === "error") {
      set({
        downloadPhase: "error",
        downloadError: progress.error ?? "Download failed",
      });
    }
  },

  checkForUpdates: (options = {}) => {
    if (inFlightCheck) return inFlightCheck;

    const generation = ++checkGeneration;
    set({ checking: true });

    let run: Promise<UpdateCheckResult> | null = null;
    run = (async (): Promise<UpdateCheckResult> => {
      try {
        const client = options.client ?? getClient();
        const raw = await client.checkForUpdates();
        const sanitized = sanitizeUpdateCheckResult(raw, APP_INFO.version);
        if (generation === checkGeneration) {
          const prev = get();
          const activeDownloadOrReady =
            prev.result?.status === "update_available" &&
            (prev.downloadPhase === "ready" ||
              prev.downloadPhase === "downloading" ||
              prev.downloadPhase === "installing");

          if (sanitized.status === "unavailable" && activeDownloadOrReady && !sanitized.cachedUpdateInvalidated) {
            set({
              checking: false,
              recheckError: sanitized.unavailableReason ?? "network",
            });
            return sanitized;
          }

          const installing = prev.downloadPhase === "installing";
          const sameReady =
            sanitized.status === "update_available" &&
            sanitized.latestVersion !== undefined &&
            prev.downloadedVersion === sanitized.latestVersion &&
            (prev.downloadPhase === "ready" || prev.downloadPhase === "downloading");
          const preserveDownloadState = sameReady || (installing && !sanitized.cachedUpdateInvalidated);
          set({
            checking: false,
            result: sanitized,
            recheckError: null,
            ...(preserveDownloadState
              ? {}
              : {
                  downloadPhase: installing ? "installing" : "idle",
                  downloadedVersion: null,
                  downloadedBytes: 0,
                  totalBytes: null,
                  downloadError: null,
                }),
          });

          if (
            !installing &&
            sanitized.status === "update_available" &&
            sanitized.canAutoInstall === true &&
            get().autoDownloadEnabled &&
            !sameReady &&
            typeof client.downloadUpdate === "function"
          ) {
            void get().downloadUpdate({ client: { downloadUpdate: client.downloadUpdate } });
          }
        }
        return sanitized;
      } catch {
        const fallback = makeUnavailableUpdateResult(APP_INFO.version, "network");
        if (generation === checkGeneration) {
          const prev = get();
          const activeDownloadOrReady =
            prev.result?.status === "update_available" &&
            (prev.downloadPhase === "ready" ||
              prev.downloadPhase === "downloading" ||
              prev.downloadPhase === "installing");
          if (activeDownloadOrReady) {
            set({ checking: false, recheckError: "network" });
          } else {
            set({ checking: false, result: fallback, recheckError: null });
          }
        }
        return fallback;
      } finally {
        if (inFlightCheck === run) {
          inFlightCheck = null;
        }
      }
    })();

    inFlightCheck = run;
    return run;
  },

  downloadUpdate: (options = {}) => {
    if (inFlightDownload) return inFlightDownload;

    const state = get();
    const version = state.result?.latestVersion ?? null;
    if (state.downloadPhase === "ready" && version && state.downloadedVersion === version) {
      return Promise.resolve({
        version,
        phase: "ready",
        downloadedBytes: state.downloadedBytes,
        ...(state.totalBytes !== null ? { totalBytes: state.totalBytes } : {}),
      });
    }

    const generation = checkGeneration;
    set({
      downloadPhase: "downloading",
      downloadedVersion: version,
      downloadedBytes: 0,
      totalBytes: null,
      downloadError: null,
      recheckError: null,
    });

    let run: Promise<UpdateDownloadProgress | null> | null = null;
    run = (async (): Promise<UpdateDownloadProgress | null> => {
      try {
        const client = options.client ?? getClient();
        const progress = await client.downloadUpdate();
        if (generation === checkGeneration) {
          get().applyDownloadProgress(progress);
        }
        return progress;
      } catch (err) {
        if (generation === checkGeneration) {
          const message = err instanceof Error ? err.message : "Failed to download update";
          set({
            downloadPhase: "error",
            downloadError: message,
          });
        }
        return null;
      } finally {
        if (inFlightDownload === run) {
          inFlightDownload = null;
        }
      }
    })();

    inFlightDownload = run;
    return run;
  },

  installUpdate: async (options = {}) => {
    const state = get();
    if (state.downloadPhase !== "ready") return false;
    set({ downloadPhase: "installing", downloadError: null });
    try {
      const client = options.client ?? getClient();
      await client.installUpdate();
      return true;
    } catch (err) {
      const message = err instanceof Error ? err.message : "Failed to install update";
      const retryReady = get().downloadedVersion !== null;
      set({
        downloadPhase: retryReady ? "ready" : "idle",
        downloadError: retryReady ? message : null,
      });
      return false;
    }
  },

  resetUpdateState: () => {
    checkGeneration += 1;
    inFlightCheck = null;
    inFlightDownload = null;
    set({
      autoCheckEnabled: true,
      autoDownloadEnabled: true,
      checkIntervalHours: DEFAULT_CHECK_INTERVAL_HOURS,
      checking: false,
      result: null,
      downloadPhase: "idle",
      downloadedVersion: null,
      downloadedBytes: 0,
      totalBytes: null,
      downloadError: null,
      recheckError: null,
    });
  },
}));
