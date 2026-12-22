/**
 * Batched, TTL-cached workspace file path verifier for Phase 2 rich Markdown links & images.
 *
 * Coalesces concurrent requests within a microtask per `(projectId, seatId)`, chunks IPC calls
 * to `<= MAX_CHECK_WORKSPACE_PATHS` (32), deduplicates in-flight lookups, and caches both hits
 * and misses for a short TTL (15s) so chat scrolling never spams `check_workspace_paths`. The daemon
 * marks folders with a trailing `/`, so the cache also knows which verified paths are folders.
 */
import { MAX_CHECK_WORKSPACE_PATHS } from "@acr/shared-types";
import type { ProjectId, SeatId } from "@acr/shared-types";

import type { DaemonClient } from "../../services/types";
import { normalizeAbsoluteLocalPath, normalizeSafeRelativePath } from "./markdownParser";

export const DEFAULT_WORKSPACE_PATH_TTL_MS = 15_000;
const DEFAULT_MAX_ENTRIES = 2048;

export type WorkspacePathCheckClient = Pick<DaemonClient, "checkWorkspacePaths" | "capabilities"> &
  Partial<Pick<DaemonClient, "readWorkspaceFile">>;

export interface WorkspacePathCacheOptions {
  ttlMs?: number;
  maxEntries?: number;
  now?: () => number;
}

interface CacheEntry {
  exists: boolean;
  directory: boolean;
  expiresAt: number;
}

export type WorkspacePathKind = "file" | "directory" | "missing";

interface PendingBatch {
  client: WorkspacePathCheckClient;
  projectId: ProjectId;
  seatId: SeatId | undefined;
  paths: Set<string>;
  promises: Map<string, Promise<boolean>>;
  resolvers: Map<string, Array<(exists: boolean) => void>>;
  scheduled: boolean;
}

export interface WorkspacePathCache {
  /** Synchronous cache lookup: `true` verified, `false` missing, `undefined` uncached/expired. */
  getCached(projectId: ProjectId, relPath: string, seatId?: SeatId): boolean | undefined;
  /** Synchronous kind lookup for a cached relative or absolute path, `undefined` when uncached/expired. */
  getCachedKind(projectId: ProjectId, relPath: string, seatId?: SeatId): WorkspacePathKind | undefined;
  /** On-demand kind probe for an absolute local path (reads at most 1 byte; directories return `isDirectory`). */
  probeAbsoluteKind(
    client: WorkspacePathCheckClient,
    projectId: ProjectId,
    absPath: string,
    seatId?: SeatId,
  ): Promise<WorkspacePathKind>;
  /** Verifies candidate relative paths in `<= 32` chunks, returning the set of normalized verified paths. */
  verifyPaths(
    client: WorkspacePathCheckClient,
    projectId: ProjectId,
    candidates: readonly string[],
    seatId?: SeatId,
  ): Promise<Set<string>>;
  /** Evicts cached entries for a project (e.g. after file changes or worktree updates). */
  invalidateProject(projectId: ProjectId): void;
  /** Stops new checks from joining the ones a dropped connection left open; known results stay. */
  retirePending(): void;
  /** Clears all cached entries (e.g. on daemon epoch rollover or transport change). */
  clear(): void;
}

function scopeKey(projectId: ProjectId, seatId?: SeatId): string {
  return seatId ? `${projectId}\0${seatId}` : `${projectId}\0`;
}

function entryKey(scope: string, normalizedPath: string): string {
  return `${scope}\0${normalizedPath}`;
}

export function createWorkspacePathCache(options: WorkspacePathCacheOptions = {}): WorkspacePathCache {
  const ttlMs = Math.max(1, options.ttlMs ?? DEFAULT_WORKSPACE_PATH_TTL_MS);
  const maxEntries = Math.max(32, options.maxEntries ?? DEFAULT_MAX_ENTRIES);
  const now = options.now ?? (() => Date.now());

  const cache = new Map<string, CacheEntry>();
  const inFlight = new Map<string, Promise<boolean>>();
  const inFlightKind = new Map<string, Promise<WorkspacePathKind>>();
  const pendingBatches = new Map<string, PendingBatch>();
  let globalGeneration = 0;
  const projectGenerations = new Map<ProjectId, number>();

  const projectGenOf = (projectId: ProjectId): number => projectGenerations.get(projectId) ?? 0;

  const setCacheEntry = (key: string, exists: boolean, directory: boolean, expiresAt: number): void => {
    if (cache.has(key)) {
      cache.delete(key);
    } else if (cache.size >= maxEntries) {
      const oldest = cache.keys().next().value;
      if (oldest !== undefined) cache.delete(oldest);
    }
    cache.set(key, { exists, directory: exists && directory, expiresAt });
  };

  const getFreshCacheEntry = (key: string): CacheEntry | undefined => {
    const entry = cache.get(key);
    if (!entry) return undefined;
    if (entry.expiresAt <= now()) {
      cache.delete(key);
      return undefined;
    }
    return entry;
  };

  const getFreshEntry = (key: string): boolean | undefined => getFreshCacheEntry(key)?.exists;

  const flushBatch = (scope: string): void => {
    const batch = pendingBatches.get(scope);
    if (!batch) return;
    pendingBatches.delete(scope);

    const allPaths = [...batch.paths];
    const chunks: string[][] = [];
    for (let i = 0; i < allPaths.length; i += MAX_CHECK_WORKSPACE_PATHS) {
      chunks.push(allPaths.slice(i, i + MAX_CHECK_WORKSPACE_PATHS));
    }

    const flushGlobalGen = globalGeneration;
    const flushProjectGen = projectGenOf(batch.projectId);
    for (const chunk of chunks) {
      void batch.client
        .checkWorkspacePaths(batch.projectId, chunk, batch.seatId)
        .then((verified) => {
          const stillFresh = flushGlobalGen === globalGeneration && projectGenOf(batch.projectId) === flushProjectGen;
          // Normalized verified path -> whether the daemon marked it as a folder (`src/features/`).
          const verifiedKinds = new Map<string, boolean>();
          if (stillFresh) {
            for (const raw of verified) {
              const norm = normalizeSafeRelativePath(raw, { allowSpaces: true });
              if (norm) verifiedKinds.set(norm, raw.endsWith("/"));
            }
          }
          const expiresAt = now() + ttlMs;
          for (const path of chunk) {
            const exists = stillFresh && verifiedKinds.has(path);
            const key = entryKey(scope, path);
            const tracked = batch.promises.get(path);
            if (stillFresh) {
              setCacheEntry(key, exists, verifiedKinds.get(path) === true, expiresAt);
            }
            if (tracked !== undefined && inFlight.get(key) === tracked) {
              inFlight.delete(key);
            }
            const callbacks = batch.resolvers.get(path);
            if (callbacks) {
              for (const resolve of callbacks) resolve(exists);
            }
          }
        })
        .catch(() => {
          // Do not cache transient errors; resolve to false so callers degrade cleanly.
          for (const path of chunk) {
            const key = entryKey(scope, path);
            const tracked = batch.promises.get(path);
            if (tracked !== undefined && inFlight.get(key) === tracked) {
              inFlight.delete(key);
            }
            const callbacks = batch.resolvers.get(path);
            if (callbacks) {
              for (const resolve of callbacks) resolve(false);
            }
          }
        });
    }
  };

  const enqueuePath = (
    client: WorkspacePathCheckClient,
    projectId: ProjectId,
    seatId: SeatId | undefined,
    scope: string,
    normalizedPath: string,
  ): Promise<boolean> => {
    const key = entryKey(scope, normalizedPath);
    const existingFlight = inFlight.get(key);
    if (existingFlight) return existingFlight;

    let batch = pendingBatches.get(scope);
    if (!batch) {
      batch = {
        client,
        projectId,
        seatId,
        paths: new Set(),
        promises: new Map(),
        resolvers: new Map(),
        scheduled: false,
      };
      pendingBatches.set(scope, batch);
    }

    const promise = new Promise<boolean>((resolve) => {
      batch.paths.add(normalizedPath);
      const list = batch.resolvers.get(normalizedPath);
      if (list) list.push(resolve);
      else batch.resolvers.set(normalizedPath, [resolve]);
    });

    batch.promises.set(normalizedPath, promise);
    inFlight.set(key, promise);

    if (!batch.scheduled) {
      batch.scheduled = true;
      queueMicrotask(() => flushBatch(scope));
    }

    return promise;
  };

  /** The new generation keeps a late answer out of the cache and away from whoever asked again. */
  const retirePending = (): void => {
    globalGeneration += 1;
    inFlight.clear();
    inFlightKind.clear();
    for (const batch of pendingBatches.values()) {
      for (const callbacks of batch.resolvers.values()) {
        for (const resolve of callbacks) resolve(false);
      }
    }
    pendingBatches.clear();
  };

  return {
    getCached: (projectId, relPath, seatId) => {
      const normalized = normalizeSafeRelativePath(relPath, { allowSpaces: true });
      if (!normalized) return false;
      return getFreshEntry(entryKey(scopeKey(projectId, seatId), normalized));
    },

    getCachedKind: (projectId, relPath, seatId) => {
      const normalized = normalizeAbsoluteLocalPath(relPath) ?? normalizeSafeRelativePath(relPath, { allowSpaces: true });
      if (!normalized) return undefined;
      const entry = getFreshCacheEntry(entryKey(scopeKey(projectId, seatId), normalized));
      if (!entry) return undefined;
      return entry.exists ? (entry.directory ? "directory" : "file") : "missing";
    },

    probeAbsoluteKind: async (client, projectId, absPath, seatId) => {
      const normalized = normalizeAbsoluteLocalPath(absPath);
      if (!normalized || !client.capabilities.workspaceFileRead || typeof client.readWorkspaceFile !== "function") {
        return "missing";
      }
      const key = entryKey(scopeKey(projectId, seatId), normalized);
      const cached = getFreshCacheEntry(key);
      if (cached) return cached.exists ? (cached.directory ? "directory" : "file") : "missing";
      const existing = inFlightKind.get(key);
      if (existing) return existing;

      const startGlobalGen = globalGeneration;
      const startProjectGen = projectGenOf(projectId);
      const pending = client
        .readWorkspaceFile(projectId, normalized, { ...(seatId ? { seatId } : {}), maxBytes: 1 })
        .then((view): WorkspacePathKind => {
          const kind: WorkspacePathKind = view.isDirectory === true ? "directory" : "file";
          if (startGlobalGen === globalGeneration && projectGenOf(projectId) === startProjectGen) {
            setCacheEntry(key, true, kind === "directory", now() + ttlMs);
          }
          return kind;
        })
        .catch((): WorkspacePathKind => "missing")
        .finally(() => {
          if (inFlightKind.get(key) === pending) {
            inFlightKind.delete(key);
          }
        });
      inFlightKind.set(key, pending);
      return pending;
    },

    verifyPaths: async (client, projectId, candidates, seatId) => {
      const verified = new Set<string>();
      if (!client.capabilities.workspaceFileRead || candidates.length === 0) {
        return verified;
      }

      const scope = scopeKey(projectId, seatId);
      const uniqueNormalized: string[] = [];
      const seen = new Set<string>();
      for (const raw of candidates) {
        const norm = normalizeSafeRelativePath(raw, { allowSpaces: true });
        if (!norm || seen.has(norm)) continue;
        seen.add(norm);
        uniqueNormalized.push(norm);
      }

      const pending: Array<{ path: string; promise: Promise<boolean> }> = [];
      for (const path of uniqueNormalized) {
        const cached = getFreshEntry(entryKey(scope, path));
        if (cached === true) {
          verified.add(path);
        } else if (cached === undefined) {
          pending.push({ path, promise: enqueuePath(client, projectId, seatId, scope, path) });
        }
      }

      if (pending.length > 0) {
        const results = await Promise.all(pending.map((item) => item.promise));
        for (let i = 0; i < pending.length; i += 1) {
          if (results[i] === true) {
            const path = pending[i]?.path;
            if (path) verified.add(path);
          }
        }
      }

      return verified;
    },

    invalidateProject: (projectId) => {
      const prefix = `${projectId}\0`;
      for (const key of [...cache.keys()]) {
        if (key.startsWith(prefix)) cache.delete(key);
      }
      for (const key of [...inFlight.keys()]) {
        if (key.startsWith(prefix)) inFlight.delete(key);
      }
      for (const key of [...inFlightKind.keys()]) {
        if (key.startsWith(prefix)) inFlightKind.delete(key);
      }
      for (const [scope, batch] of [...pendingBatches.entries()]) {
        if (!scope.startsWith(prefix)) continue;
        pendingBatches.delete(scope);
        for (const callbacks of batch.resolvers.values()) {
          for (const resolve of callbacks) resolve(false);
        }
      }
      projectGenerations.set(projectId, projectGenOf(projectId) + 1);
    },

    retirePending,

    clear: () => {
      retirePending();
      cache.clear();
      projectGenerations.clear();
    },
  };
}

/** Shared application-wide workspace path verifier cache. */
export const workspacePathCache = createWorkspacePathCache();
