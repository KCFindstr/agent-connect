/** Build Mode: place / move / rotate, anchor orphaning to Project Storage, and undo / redo. */
import type { AxialRotation, CampusSnapshot, TownObject } from "@acr/shared-types";

import type { BuildPlacementPreview } from "../../campus";
import { cellKey, nextRot } from "../../campus/IsoMath";
import { type AllowedFloorTileKind, catalogItemFor, isAllowedFloorTileKind } from "../../features/build-mode/buildCatalog";
import { registerEffectiveFloorTileResolver } from "../../features/build-mode/campusReadiness";
import { MAX_LAYOUT_BATCH_EDITS } from "../../features/build-mode/roomPresets";
import { translateCurrent } from "../../i18n";
import type { BuildEditRequest } from "../../services";
import { DaemonClientError, assertValidProjectName, isProjectAnchorKind, randomId } from "../../services";
import { pushToast } from "../../ui";
import type { GuildGet, GuildSet, ScopeOrigin } from "./support";
import { captureScopeOrigin, getClient, isScopeOriginActive, reportError } from "./support";
import type { GuildBuildActions } from "./types";

function assertAxialRot(rot: number): AxialRotation {
  if (!Number.isInteger(rot) || rot < 0 || rot > 3) {
    throw new DaemonClientError("INVALID_INPUT", `rotation must be an integer in 0..=3, got ${String(rot)}`);
  }
  return rot as AxialRotation;
}

function rugSpanMetadata(preview: BuildPlacementPreview): Record<string, unknown> {
  if (preview.stationKind !== "rug_pod" || preview.cells.length === 0) return {};
  let minGx = Infinity;
  let maxGx = -Infinity;
  let minGz = Infinity;
  let maxGz = -Infinity;
  for (const cell of preview.cells) {
    if (cell.gx < minGx) minGx = cell.gx;
    if (cell.gx > maxGx) maxGx = cell.gx;
    if (cell.gz < minGz) minGz = cell.gz;
    if (cell.gz > maxGz) maxGz = cell.gz;
  }
  const spanX = maxGx - minGx + 1;
  const spanZ = maxGz - minGz + 1;
  // Store rot-0 (w, h) so quarter-turn swaps (rot 1 / 3) reproduce the exact placed footprint.
  const quarterTurn = preview.rot % 2 === 1;
  return { w: quarterTurn ? spanZ : spanX, h: quarterTurn ? spanX : spanZ };
}

function lastIndexWhere<T>(items: readonly T[], predicate: (item: T) => boolean): number {
  for (let index = items.length - 1; index >= 0; index -= 1) {
    const item = items[index];
    if (item !== undefined && predicate(item)) return index;
  }
  return -1;
}

export interface FloorWriteScopeSnapshot {
  readonly scopeKey: string;
  readonly snapshot: CampusSnapshot | null;
}

/**
 * Scope-bound tracker for queued/in-flight floor-brush strokes and post-commit failed-refresh
 * overrides. Ensures stale writes never leak across `(client, sessionGen, epoch)` switches and
 * preserves committed paint locally until reconciled by a newer authoritative snapshot.
 */
export class FloorWriteTracker {
  private nextWriteId = 0;
  private readonly pending: Array<{
    writeId: number;
    scopeKey: string;
    cells: ReadonlyMap<string, AllowedFloorTileKind>;
  }> = [];
  private readonly committedUnrefreshed: Array<{
    writeId: number;
    scopeKey: string;
    snapshotRef: CampusSnapshot | null;
    cells: ReadonlyMap<string, AllowedFloorTileKind>;
  }> = [];

  enqueue(scopeKey: string, cells: ReadonlyMap<string, AllowedFloorTileKind>): number {
    const writeId = ++this.nextWriteId;
    this.pending.push({ writeId, scopeKey, cells });
    return writeId;
  }

  /** Promote a committed stroke whose post-commit refresh failed before removing its pending marker. */
  recordCommittedUnrefreshed(
    writeId: number,
    scopeKey: string,
    snapshotRef: CampusSnapshot | null,
    cells: ReadonlyMap<string, AllowedFloorTileKind>,
  ): void {
    this.committedUnrefreshed.push({ writeId, scopeKey, snapshotRef, cells });
  }

  complete(writeId: number): void {
    const idx = this.pending.findIndex((entry) => entry.writeId === writeId);
    if (idx >= 0) this.pending.splice(idx, 1);
  }

  overrideFor(key: string, live: FloorWriteScopeSnapshot): AllowedFloorTileKind | null {
    for (let i = this.committedUnrefreshed.length - 1; i >= 0; i -= 1) {
      const entry = this.committedUnrefreshed[i]!;
      if (entry.scopeKey !== live.scopeKey || entry.snapshotRef !== live.snapshot) {
        this.committedUnrefreshed.splice(i, 1);
      }
    }
    for (let i = this.pending.length - 1; i >= 0; i -= 1) {
      const entry = this.pending[i];
      if (!entry || entry.scopeKey !== live.scopeKey) continue;
      const hit = entry.cells.get(key);
      if (hit !== undefined) return hit;
    }
    for (let i = this.committedUnrefreshed.length - 1; i >= 0; i -= 1) {
      const entry = this.committedUnrefreshed[i];
      if (!entry) continue;
      const hit = entry.cells.get(key);
      if (hit !== undefined) return hit;
    }
    return null;
  }
}

export function snapshotMatchesFloorCells(
  snapshot: CampusSnapshot | null,
  expectedCells: ReadonlyMap<string, AllowedFloorTileKind>,
): boolean {
  if (!snapshot) return false;
  for (const [key, expectedKind] of expectedCells) {
    const tile = snapshot.tiles.find((t) => cellKey(t.gx, t.gz) === key);
    if (!tile || tile.tileKind !== expectedKind || tile.variant !== null) return false;
  }
  return true;
}

/**
 * Fetch an authoritative post-commit snapshot. If the first `getCampusSnapshot()` call coalesced onto
 * a pre-commit in-flight refresh and returned stale tile kinds, immediately force one fresh post-commit
 * read now that the pre-commit refresh has settled.
 */
export async function fetchPostCommitSnapshot(
  fetchSnapshot: () => Promise<CampusSnapshot>,
  expectedFloorCells?: ReadonlyMap<string, AllowedFloorTileKind>,
  isStillActive: () => boolean = () => true,
): Promise<CampusSnapshot | null> {
  const first = await fetchSnapshot();
  if (!isStillActive()) return null;
  if (!expectedFloorCells || expectedFloorCells.size === 0 || snapshotMatchesFloorCells(first, expectedFloorCells)) {
    return first;
  }
  const second = await fetchSnapshot();
  if (!isStillActive()) return null;
  return second;
}

/**
 * Per-scope serial execution queue so floor brush strokes within the same `(client, sessionGen, epoch)`
 * execute strictly in order while an abandoned/stalled scope NEVER head-of-line blocks a newly connected scope.
 */
export class ScopedSerialQueue {
  private readonly tails = new Map<string, Promise<void>>();

  enqueue<T>(scopeKey: string, task: () => Promise<T>): Promise<T> {
    for (const existingKey of [...this.tails.keys()]) {
      if (existingKey !== scopeKey) {
        this.tails.delete(existingKey);
      }
    }
    const prev = this.tails.get(scopeKey) ?? Promise.resolve();
    const run = prev.then(task, task);
    const tail = run.then(
      () => undefined,
      () => undefined,
    );
    this.tails.set(scopeKey, tail);
    void tail.finally(() => {
      if (this.tails.get(scopeKey) === tail) {
        this.tails.delete(scopeKey);
      }
    });
    return run;
  }

  get activeScopeCount(): number {
    return this.tails.size;
  }
}

export function createBuildActions(set: GuildSet, get: GuildGet): GuildBuildActions {
  const refreshSnapshot = async (
    origin?: ScopeOrigin,
    expectedFloorCells?: ReadonlyMap<string, AllowedFloorTileKind>,
  ): Promise<void> => {
    const client = origin ? origin.client : getClient();
    const nextSnapshot = await fetchPostCommitSnapshot(
      () => client.getCampusSnapshot(),
      expectedFloorCells,
      () => (origin ? isScopeOriginActive(get, origin) : true),
    );
    if (!nextSnapshot) return;
    get().setSnapshot(nextSnapshot);
  };

  const unsupported = (operationKey: "build.title" | "projectSetup.title"): false => {
    reportError(new DaemonClientError("SERVICE_UNAVAILABLE", translateCurrent("errors.unsupported", { operation: translateCurrent(operationKey) })));
    return false;
  };

  const validateEditRotations = (edit: BuildEditRequest): void => {
    if (edit.kind === "place_object") assertAxialRot(edit.object.rot);
    else if (edit.kind === "move_object") assertAxialRot(edit.rot);
    else if (edit.kind === "batch") {
      for (const child of edit.edits) {
        if (child.kind === "place_object") assertAxialRot(child.object.rot);
        else if (child.kind === "move_object") assertAxialRot(child.rot);
      }
    }
  };

  /** Apply an edit fenced to `(client, session, epoch)`; post-commit refresh failures never roll back commit status. */
  const applyEditInternal = async (
    edit: BuildEditRequest,
    keepRedo = false,
    originOverride?: ScopeOrigin,
    expectedFloorCells?: ReadonlyMap<string, AllowedFloorTileKind>,
  ): Promise<{ committed: boolean; refreshed: boolean }> => {
    if (!get().capabilities.buildEdit) {
      unsupported("build.title");
      return { committed: false, refreshed: false };
    }
    let origin: ScopeOrigin;
    try {
      origin = originOverride ?? captureScopeOrigin(get);
    } catch (error) {
      reportError(error);
      return { committed: false, refreshed: false };
    }
    if (!isScopeOriginActive(get, origin)) {
      return { committed: false, refreshed: false };
    }
    try {
      validateEditRotations(edit);
      const undo = await origin.client.applyBuildEdit(edit);
      if (!isScopeOriginActive(get, origin)) {
        return { committed: false, refreshed: false };
      }
      set((state) => ({
        buildHistory: [...state.buildHistory, { edit, undo }],
        redoStack: keepRedo ? state.redoStack : [],
      }));
    } catch (error) {
      if (isScopeOriginActive(get, origin)) reportError(error);
      return { committed: false, refreshed: false };
    }
    try {
      await refreshSnapshot(origin, expectedFloorCells);
      return { committed: true, refreshed: true };
    } catch (error) {
      // Edit is already committed on the daemon; surface refresh warning without rolling back success.
      if (isScopeOriginActive(get, origin)) reportError(error);
      return { committed: true, refreshed: false };
    }
  };

  const applyEdit = async (edit: BuildEditRequest, keepRedo = false): Promise<boolean> => {
    const outcome = await applyEditInternal(edit, keepRedo);
    return outcome.committed;
  };

  const clientIds = new WeakMap<object, number>();
  let nextClientId = 0;
  const scopeKeyFor = (origin: ScopeOrigin): string => {
    let cid = clientIds.get(origin.client);
    if (cid === undefined) {
      cid = ++nextClientId;
      clientIds.set(origin.client, cid);
    }
    return `${cid}:${origin.sessionGen}:${origin.epoch ?? "none"}`;
  };

  const liveScopeSnapshot = (): FloorWriteScopeSnapshot | null => {
    try {
      const origin = captureScopeOrigin(get);
      return { scopeKey: scopeKeyFor(origin), snapshot: get().snapshot };
    } catch {
      return null;
    }
  };

  const floorWriteQueue = new ScopedSerialQueue();
  const floorTracker = new FloorWriteTracker();

  const pendingTileOverrideFor = (key: string): AllowedFloorTileKind | null => {
    const live = liveScopeSnapshot();
    return live ? floorTracker.overrideFor(key, live) : null;
  };

  registerEffectiveFloorTileResolver((gx, gz) => pendingTileOverrideFor(cellKey(gx, gz)));

  const effectiveFloorKind = (gx: number, gz: number): { exists: boolean; tileKind: string; variant: string | null } => {
    const existing = get().snapshot?.tiles.find((tile) => tile.gx === gx && tile.gz === gz);
    if (!existing) return { exists: false, tileKind: "", variant: null };
    const pending = pendingTileOverrideFor(cellKey(gx, gz));
    if (pending !== null) return { exists: true, tileKind: pending, variant: null };
    return { exists: true, tileKind: existing.tileKind, variant: existing.variant };
  };

  const paintFloorCells = async (cells: ReadonlyArray<{ gx: number; gz: number }>, tileKind: string): Promise<boolean> => {
    if (!isAllowedFloorTileKind(tileKind)) {
      reportError(new DaemonClientError("INVALID_INPUT", `tileKind \`${tileKind}\` is not an allowed floor tile`));
      return false;
    }
    if (!get().capabilities.buildEdit) {
      return unsupported("build.title");
    }
    let origin: ScopeOrigin;
    try {
      origin = captureScopeOrigin(get);
    } catch (error) {
      reportError(error);
      return false;
    }
    const originScopeKey = scopeKeyFor(origin);
    const uniqueCells: Array<{ gx: number; gz: number; key: string }> = [];
    const seen = new Set<string>();
    for (const cell of cells) {
      if (!Number.isSafeInteger(cell.gx) || !Number.isSafeInteger(cell.gz)) continue;
      const key = cellKey(cell.gx, cell.gz);
      if (seen.has(key)) continue;
      seen.add(key);
      const current = effectiveFloorKind(cell.gx, cell.gz);
      if (!current.exists) continue;
      if (current.tileKind === tileKind && current.variant === null) continue;
      uniqueCells.push({ gx: cell.gx, gz: cell.gz, key });
    }
    if (uniqueCells.length > MAX_LAYOUT_BATCH_EDITS) {
      reportError(
        new DaemonClientError(
          "INVALID_INPUT",
          `floor brush stroke cannot exceed ${MAX_LAYOUT_BATCH_EDITS} tiles (got ${uniqueCells.length})`,
        ),
      );
      return false;
    }
    if (uniqueCells.length === 0) return true;

    const cellMap = new Map<string, AllowedFloorTileKind>();
    for (const cell of uniqueCells) {
      cellMap.set(cell.key, tileKind);
    }
    const writeId = floorTracker.enqueue(originScopeKey, cellMap);

    let result = false;
    const run = async (): Promise<void> => {
      try {
        if (!isScopeOriginActive(get, origin)) {
          result = false;
          return;
        }
        const edit: BuildEditRequest =
          uniqueCells.length === 1
            ? {
                kind: "set_tile",
                tile: { gx: uniqueCells[0]!.gx, gz: uniqueCells[0]!.gz, tileKind, variant: null },
              }
            : {
                kind: "batch",
                label: `Paint ${(() => {
                  const brushItem = catalogItemFor(tileKind);
                  return brushItem ? translateCurrent(brushItem.labelKey) : tileKind;
                })()} (${uniqueCells.length})`,
                edits: uniqueCells.map((cell) => ({
                  kind: "set_tile" as const,
                  tile: { gx: cell.gx, gz: cell.gz, tileKind, variant: null },
                })),
              };
        const outcome = await applyEditInternal(edit, false, origin, cellMap);
        result = outcome.committed;
        // If commit succeeded on the daemon but snapshot refresh failed, preserve committed tile state
        // locally until reconciled by a newer authoritative snapshot so follow-up strokes never turn into no-ops!
        if (outcome.committed && !outcome.refreshed && isScopeOriginActive(get, origin)) {
          floorTracker.recordCommittedUnrefreshed(writeId, originScopeKey, get().snapshot, cellMap);
        }
      } finally {
        floorTracker.complete(writeId);
      }
    };

    await floorWriteQueue.enqueue(originScopeKey, run);
    return result;
  };

  const paintFloorTile = async (gx: number, gz: number, tileKind: string): Promise<boolean> => {
    if (!isAllowedFloorTileKind(tileKind)) {
      reportError(new DaemonClientError("INVALID_INPUT", `tileKind \`${tileKind}\` is not an allowed floor tile`));
      return false;
    }
    const existing = get().snapshot?.tiles.find((tile) => tile.gx === gx && tile.gz === gz);
    if (!existing) return false;
    return paintFloorCells([{ gx, gz }], tileKind);
  };

  const findObject = (objectId: string): TownObject | null =>
    get().snapshot?.objects.find((object) => object.id === objectId) ?? null;

  return {
    placeOrMoveObject: async (preview) => {
      if (!preview.valid) return false;
      if (preview.mode === "tile") {
        // Keep the floor brush active across clicks/drags (`useCampusCallbacks` clears draft only on `true`).
        const cells = preview.cells.length > 0 ? preview.cells : [{ gx: preview.gx, gz: preview.gz }];
        await paintFloorCells(cells, preview.assetId);
        return false;
      }
      const rot = assertAxialRot(preview.rot);
      const edit: BuildEditRequest = preview.movingObjectId
        ? { kind: "move_object", objectId: preview.movingObjectId, gx: preview.gx, gz: preview.gz, rot }
        : {
            kind: "place_object",
            object: {
              id: randomId("obj"),
              kind: preview.stationKind,
              assetId: preview.assetId,
              gx: preview.gx,
              gz: preview.gz,
              rot,
              projectId: preview.snappedProjectId,
              metadata: rugSpanMetadata(preview),
            },
          };
      return applyEdit(edit);
    },

    paintFloorTile,

    applyBuildBatch: async (label, edits) => {
      if (edits.length === 0) return false;
      return applyEdit({ kind: "batch", label, edits: [...edits] });
    },

    foundProjectPod: async (draft, preview, draftId?: string | null) => {
      if (!preview.valid || !isProjectAnchorKind(preview.stationKind)) return null;
      const { capabilities } = get();
      if (!capabilities.podCreation || !capabilities.buildEdit) {
        unsupported("projectSetup.title");
        return null;
      }
      const stableDraftId = draftId ?? randomId("found");
      try {
        const rot = assertAxialRot(preview.rot);
        const retryEntry = get().pendingFoundedPod;
        // Key retries by the stable founding draft ID so repositioning to another tile reuses the created pod (P2 #4).
        let pod = retryEntry && retryEntry.draftId === stableDraftId ? retryEntry.pod : null;
        if (!pod) {
          assertValidProjectName(draft.name);
          pod = await getClient().createProjectPod(draft);
          set({ pendingFoundedPod: { draftId: stableDraftId, pod } });
        }
        const placed = await applyEdit({
          kind: "place_object",
          object: {
            id: randomId("obj"),
            kind: preview.stationKind,
            assetId: preview.assetId,
            gx: preview.gx,
            gz: preview.gz,
            rot,
            projectId: pod.id,
            metadata: {
              ...rugSpanMetadata(preview),
              label: translateCurrent(preview.stationKind === "rug_pod" ? "projectSetup.carpetLabel" : "projectSetup.deskLabel", { name: pod.name }),
            },
          },
        });
        if (!placed) {
          // The pod exists but has no anchor: retain `pendingFoundedPod` so retrying (even at a new tile) reuses it.
          await refreshSnapshot().catch(() => undefined);
          pushToast({
            tone: "warning",
            title: translateCurrent("projectSetup.deskFailed", { name: pod.name }),
            message: translateCurrent("projectSetup.deskFailedHint"),
          });
          return { pod, placed: false };
        }
        set({ pendingFoundedPod: null });
        void get().refreshWhiteboard(pod.id);
        pushToast({ tone: "success", title: translateCurrent("projectSetup.founded", { name: pod.name }) });
        return { pod, placed: true };
      } catch (error) {
        reportError(error);
        return null;
      }
    },

    abandonPendingFounding: () => set({ pendingFoundedPod: null }),

    rotateObject: async (objectId) => {
      const object = findObject(objectId);
      if (!object) return;
      await applyEdit({ kind: "move_object", objectId, gx: object.gx, gz: object.gz, rot: nextRot(object.rot) });
    },

    orphanDesk: async (objectId) => {
      const object = findObject(objectId);
      if (!object) return;
      const ok = await applyEdit({ kind: "remove_object", objectId });
      const pod = get().orphanedProjects.find((candidate) => candidate.id === object.projectId);
      if (ok && pod) {
        pushToast({ tone: "info", title: translateCurrent("build.storage.title"), message: translateCurrent("build.storage.moved", { name: pod.name }) });
      }
    },

    restoreProjectFromStorage: async (projectId, deskObjectId) => {
      await applyEdit({ kind: "restore_orphaned_project", projectId, deskObjectId });
    },

    undoBuild: async () => {
      if (!get().capabilities.buildEdit) {
        unsupported("build.title");
        return;
      }
      try {
        const undone = await getClient().undoBuildEdit();
        if (undone) {
          set((state) => {
            const index = lastIndexWhere(state.buildHistory, (entry) => entry.undo.undoId === undone.undoId);
            const entry = index >= 0 ? state.buildHistory[index] : undefined;
            return {
              buildHistory: index >= 0 ? state.buildHistory.filter((_, i) => i !== index) : state.buildHistory,
              redoStack: entry ? [...state.redoStack, entry.edit] : state.redoStack,
            };
          });
        }
        await refreshSnapshot();
      } catch (error) {
        reportError(error);
      }
    },

    redoBuild: async () => {
      const edit = get().redoStack.at(-1);
      if (!edit) return;
      set((state) => ({ redoStack: state.redoStack.slice(0, -1) }));
      const ok = await applyEdit(edit, true);
      if (!ok) set((state) => ({ redoStack: [...state.redoStack, edit] }));
    },
  };
}
