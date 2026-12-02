/** Build Mode: place / move / rotate, anchor orphaning to Project Storage, and undo / redo. */
import type { AxialRotation, CampusSnapshot, TownObject } from "@acr/shared-types";

import type { BuildPlacementPreview } from "../../campus/types";
import { cellKey, nextRot } from "../../campus/IsoMath";
import { type AllowedFloorTileKind, catalogItemFor, isAllowedFloorTileKind } from "../../features/build-mode/buildCatalog";
import { registerEffectiveFloorTileResolver } from "../../features/build-mode/campusReadiness";
import { MAX_LAYOUT_TILES } from "../../features/build-mode/layoutTransfer";
import { MAX_LAYOUT_BATCH_EDITS } from "../../features/build-mode/roomPresets";
import { translateCurrent } from "../../i18n";
import type { BuildEditRequest } from "../../services";
import { DaemonClientError, assertValidProjectName, isProjectAnchorKind, randomId } from "../../services";
import { pushToast } from "../../ui";
import type { GuildGet, GuildSet, ScopeOrigin } from "./support";
import { captureScopeOrigin, isScopeOriginActive, reportError } from "./support";
import type { BuildChunksOutcome, BuildHistoryStep, GuildBuildActions, PlannedBuildChunksOutcome } from "./types";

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
  expectedCells: ReadonlyMap<string, AllowedFloorTileKind | null>,
): boolean {
  if (!snapshot) return false;
  const tiles = new Map(snapshot.tiles.map((tile) => [cellKey(tile.gx, tile.gz), tile]));
  for (const [key, expectedKind] of expectedCells) {
    const tile = tiles.get(key);
    if (expectedKind === null ? tile !== undefined : tile?.tileKind !== expectedKind || tile.variant !== null) return false;
  }
  return true;
}

export function snapshotLayoutSignature(snapshot: CampusSnapshot | null): string {
  if (!snapshot) return "";
  const tiles = [...snapshot.tiles]
    .sort((a, b) => a.gx - b.gx || a.gz - b.gz)
    .map((tile) => `${tile.gx},${tile.gz}:${tile.tileKind}:${tile.variant ?? ""}`)
    .join("|");
  const objects = [...snapshot.objects]
    .sort((a, b) => a.id.localeCompare(b.id))
    .map((obj) => `${obj.id}:${obj.kind}:${obj.assetId}:${obj.gx},${obj.gz}:${obj.rot}:${obj.projectId ?? ""}`)
    .join("|");
  return `${tiles}#${objects}`;
}

/**
 * Fetch an authoritative post-commit snapshot. If the first `getCampusSnapshot()` call coalesced onto
 * a pre-commit in-flight refresh and returned stale tile kinds (or an unchanged pre-undo layout),
 * immediately force one fresh post-commit read now that the pre-commit refresh has settled.
 */
export async function fetchPostCommitSnapshot(
  fetchSnapshot: () => Promise<CampusSnapshot>,
  expectedFloorCells?: ReadonlyMap<string, AllowedFloorTileKind | null>,
  isStillActive: () => boolean = () => true,
  isStaleSnapshot?: (snapshot: CampusSnapshot) => boolean,
): Promise<CampusSnapshot | null> {
  const first = await fetchSnapshot();
  if (!isStillActive()) return null;
  const matchesExpected =
    !expectedFloorCells || expectedFloorCells.size === 0 || snapshotMatchesFloorCells(first, expectedFloorCells);
  if (matchesExpected && !isStaleSnapshot?.(first)) {
    return first;
  }
  const second = await fetchSnapshot();
  if (!isStillActive()) return null;
  return second;
}

/**
 * Serialize build operations within each client, session and epoch. A stalled old scope
 * cannot block operations in a newly connected scope.
 */
export class ScopedSerialQueue {
  private readonly tails = new Map<string, Promise<void>>();

  enqueue<T>(scopeKey: string, task: () => Promise<T>): Promise<T> {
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
    origin: ScopeOrigin,
    expectedFloorCells?: ReadonlyMap<string, AllowedFloorTileKind | null>,
    isStaleSnapshot?: (snapshot: CampusSnapshot) => boolean,
  ): Promise<void> => {
    const nextSnapshot = await fetchPostCommitSnapshot(
      () => origin.client.getCampusSnapshot(),
      expectedFloorCells,
      () => isScopeOriginActive(get, origin),
      isStaleSnapshot,
    );
    if (!nextSnapshot || !isScopeOriginActive(get, origin)) return;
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
    origin: ScopeOrigin,
    expectedFloorCells?: ReadonlyMap<string, AllowedFloorTileKind>,
  ): Promise<{ committed: boolean; refreshed: boolean }> => {
    if (!get().capabilities.buildEdit) {
      unsupported("build.title");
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
        buildHistory: [...state.buildHistory, [{ edit, undo }]],
        redoStack: [],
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

  const writeQueue = new ScopedSerialQueue();

  const runBuild = async <T>(fallback: T, task: (origin: ScopeOrigin) => Promise<T>): Promise<T> => {
    try {
      const origin = captureScopeOrigin(get);
      return await writeQueue.enqueue(scopeKeyFor(origin), async () => {
        if (!isScopeOriginActive(get, origin)) return fallback;
        return task(origin);
      });
    } catch (error) {
      reportError(error);
      return fallback;
    }
  };
  const applyEdit = (edit: BuildEditRequest): Promise<boolean> =>
    runBuild(false, async (origin) => (await applyEditInternal(edit, origin)).committed);

  const applyGroup = async (
    origin: ScopeOrigin,
    edits: readonly BuildEditRequest[],
    keepRedo = false,
  ): Promise<BuildChunksOutcome> => {
    const steps: BuildHistoryStep[] = [];
    let stopped: BuildChunksOutcome["stopped"] = null;
    const scopeActive = () => isScopeOriginActive(get, origin);
    for (const edit of edits) {
      if (!scopeActive()) break;
      if (!get().capabilities.buildEdit) {
        unsupported("build.title");
        stopped = "chunk_failed";
        break;
      }
      try {
        validateEditRotations(edit);
        const undo = await origin.client.applyBuildEdit(edit);
        steps.push({ edit, undo });
      } catch (error) {
        if (scopeActive()) reportError(error);
        stopped = "chunk_failed";
        break;
      }
    }
    if (scopeActive() && steps.length > 0) {
      set((state) => ({ buildHistory: [...state.buildHistory, steps], redoStack: keepRedo ? state.redoStack : [] }));
      const expectedFloorCells = new Map<string, AllowedFloorTileKind | null>();
      for (const { edit } of steps) {
        for (const child of edit.kind === "batch" ? edit.edits : [edit]) {
          if (child.kind === "set_tile" && isAllowedFloorTileKind(child.tile.tileKind)) {
            expectedFloorCells.set(cellKey(child.tile.gx, child.tile.gz), child.tile.tileKind);
          } else if (child.kind === "remove_tile") {
            expectedFloorCells.set(cellKey(child.gx, child.gz), null);
          }
        }
      }
      try {
        await refreshSnapshot(origin, expectedFloorCells);
      } catch (error) {
        if (scopeActive()) reportError(error);
      }
    }
    return { committedChunks: steps.length, stopped: scopeActive() ? stopped : "scope_changed" };
  };

  const applyBuildChunks: GuildBuildActions["applyBuildChunks"] = async (label, chunks) => {
    if (chunks.some((chunk) => chunk.length === 0 || chunk.length > MAX_LAYOUT_BATCH_EDITS ||
        chunk.some((edit) => edit.kind === "batch"))) {
      return { committedChunks: 0, stopped: "invalid" };
    }
    const edits = chunks.map((chunk): BuildEditRequest => ({ kind: "batch", label, edits: [...chunk] }));
    return runBuild<BuildChunksOutcome>({ committedChunks: 0, stopped: "scope_changed" }, (origin) => applyGroup(origin, edits));
  };

  const applyPlannedBuildChunks: GuildBuildActions["applyPlannedBuildChunks"] = async (planForSnapshot) =>
    runBuild<PlannedBuildChunksOutcome>(
      { committedChunks: 0, totalChunks: 0, stopped: "scope_changed" },
      async (origin) => {
        const snapshot = get().snapshot;
        if (!snapshot) return { committedChunks: 0, totalChunks: 0, stopped: "invalid" };
        const plan = planForSnapshot(snapshot);
        if (!plan) return { committedChunks: 0, totalChunks: 0, stopped: "invalid" };
        if (plan.chunks.length === 0) return { committedChunks: 0, totalChunks: 0, stopped: null };
        if (
          plan.chunks.some(
            (chunk) =>
              chunk.length === 0 ||
              chunk.length > MAX_LAYOUT_BATCH_EDITS ||
              chunk.some((edit) => edit.kind === "batch"),
          )
        ) {
          return { committedChunks: 0, totalChunks: plan.chunks.length, stopped: "invalid" };
        }
        const edits = plan.chunks.map((chunk): BuildEditRequest => ({ kind: "batch", label: plan.label, edits: [...chunk] }));
        const outcome = await applyGroup(origin, edits);
        return { ...outcome, totalChunks: plan.chunks.length };
      },
    );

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
    const candidateCells: Array<{ gx: number; gz: number; key: string }> = [];
    const seen = new Set<string>();
    for (const cell of cells) {
      if (!Number.isSafeInteger(cell.gx) || !Number.isSafeInteger(cell.gz)) continue;
      const key = cellKey(cell.gx, cell.gz);
      if (seen.has(key)) continue;
      seen.add(key);
      candidateCells.push({ gx: cell.gx, gz: cell.gz, key });
    }
    if (candidateCells.length > MAX_LAYOUT_BATCH_EDITS) {
      reportError(
        new DaemonClientError(
          "INVALID_INPUT",
          `floor brush stroke cannot exceed ${MAX_LAYOUT_BATCH_EDITS} tiles (got ${candidateCells.length})`,
        ),
      );
      return false;
    }
    if (candidateCells.length === 0) return true;

    let result = false;
    const run = async (): Promise<void> => {
      let writeId: number | null = null;
      try {
        if (!isScopeOriginActive(get, origin)) {
          result = false;
          return;
        }
        // Re-evaluate existence and no-op state INSIDE the FIFO queue against the live post-preceding snapshot.
        const uniqueCells: Array<{ gx: number; gz: number; key: string }> = [];
        for (const cell of candidateCells) {
          const current = effectiveFloorKind(cell.gx, cell.gz);
          if (!current.exists) continue;
          if (current.tileKind === tileKind && current.variant === null) continue;
          uniqueCells.push(cell);
        }
        if (uniqueCells.length === 0) {
          result = true;
          return;
        }
        const cellMap = new Map<string, AllowedFloorTileKind>();
        for (const cell of uniqueCells) {
          cellMap.set(cell.key, tileKind);
        }
        writeId = floorTracker.enqueue(originScopeKey, cellMap);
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
        const outcome = await applyEditInternal(edit, origin, cellMap);
        result = outcome.committed;
        // If commit succeeded on the daemon but snapshot refresh failed, preserve committed tile state
        // locally until reconciled by a newer authoritative snapshot so follow-up strokes never turn into no-ops!
        if (outcome.committed && !outcome.refreshed && isScopeOriginActive(get, origin)) {
          floorTracker.recordCommittedUnrefreshed(writeId, originScopeKey, get().snapshot, cellMap);
        }
      } finally {
        if (writeId !== null) floorTracker.complete(writeId);
      }
    };

    await writeQueue.enqueue(originScopeKey, run);
    return result;
  };

  const paintFloorTile = async (gx: number, gz: number, tileKind: string): Promise<boolean> => {
    if (!isAllowedFloorTileKind(tileKind)) {
      reportError(new DaemonClientError("INVALID_INPUT", `tileKind \`${tileKind}\` is not an allowed floor tile`));
      return false;
    }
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

    applyBuildChunks,

    applyPlannedBuildChunks,

    expandRoom: async (label, chunks) => {
      const tileCount = chunks.reduce((total, chunk) => total + chunk.length, 0);
      if (tileCount > MAX_LAYOUT_TILES || chunks.length > MAX_LAYOUT_TILES ||
        chunks.some((chunk) => chunk.length === 0 || chunk.length > MAX_LAYOUT_BATCH_EDITS ||
          chunk.some((edit) => edit.kind !== "set_tile"))) {
        return { committedChunks: 0, committedTiles: 0, stopped: "invalid" };
      }
      const result = await applyBuildChunks(label, chunks);
      return {
        ...result,
        committedTiles: chunks.slice(0, result.committedChunks).reduce((total, chunk) => total + chunk.length, 0),
      };
    },

    foundProjectPod: (draft, preview, draftId) => runBuild<Awaited<ReturnType<GuildBuildActions["foundProjectPod"]>>>(null, async (origin) => {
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
          pod = await origin.client.createProjectPod(draft);
          if (!isScopeOriginActive(get, origin)) return null;
          set({ pendingFoundedPod: { draftId: stableDraftId, pod } });
        }
        const outcome = await applyEditInternal({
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
        }, origin);
        if (!isScopeOriginActive(get, origin)) return null;
        if (!outcome.committed) {
          // The pod exists but has no anchor: retain `pendingFoundedPod` so retrying (even at a new tile) reuses it.
          await refreshSnapshot(origin).catch(() => undefined);
          if (!isScopeOriginActive(get, origin)) return null;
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
        if (isScopeOriginActive(get, origin)) reportError(error);
        return null;
      }
    }),

    abandonPendingFounding: () => set({ pendingFoundedPod: null }),

    rotateObject: (objectId) => runBuild(undefined, async (origin) => {
      const object = findObject(objectId);
      if (!object) return;
      await applyEditInternal({ kind: "move_object", objectId, gx: object.gx, gz: object.gz, rot: nextRot(object.rot) }, origin);
    }),

    orphanDesk: (objectId) => runBuild(undefined, async (origin) => {
      const object = findObject(objectId);
      if (!object) return;
      const { committed } = await applyEditInternal({ kind: "remove_object", objectId }, origin);
      const pod = get().orphanedProjects.find((candidate) => candidate.id === object.projectId);
      if (committed && pod && isScopeOriginActive(get, origin)) {
        pushToast({ tone: "info", title: translateCurrent("build.storage.title"), message: translateCurrent("build.storage.moved", { name: pod.name }) });
      }
    }),

    restoreProjectFromStorage: async (projectId, deskObjectId) => {
      await applyEdit({ kind: "restore_orphaned_project", projectId, deskObjectId });
    },

    undoBuild: async () => {
      let origin: ScopeOrigin;
      try {
        origin = captureScopeOrigin(get);
      } catch (error) {
        reportError(error);
        return;
      }
      const scopeActive = () => isScopeOriginActive(get, origin);
      await writeQueue.enqueue(scopeKeyFor(origin), async () => {
        if (!scopeActive()) return;
        if (!get().capabilities.buildEdit) {
          unsupported("build.title");
          return;
        }
        const group = get().buildHistory.at(-1);
        const guarded = get().capabilities.compoundUndo === true;
        const last = (group?.length ?? 1) - 1;
        const redo: BuildEditRequest[] = [];
        const beforeUndoSig = snapshotLayoutSignature(get().snapshot);
        let undidAny = false;
        try {
          // A blind transport gets one pop per user action. Only a guarded pop may continue a group.
          for (let index = last; index >= (guarded ? 0 : last) && scopeActive(); index -= 1) {
            const expectedUndoId = group?.[index]?.undo.undoId;
            const undone = await origin.client.undoBuildEdit(guarded ? expectedUndoId : undefined);
            if (!undone || !scopeActive()) break;
            undidAny = true;
            const history = get().buildHistory;
            const groupIndex = lastIndexWhere(history, (steps) => steps.some(({ undo }) => undo.undoId === undone.undoId));
            const matchingGroup = history[groupIndex];
            const step = matchingGroup?.find(({ undo }) => undo.undoId === undone.undoId);
            if (matchingGroup && step) {
              const remaining = matchingGroup.filter((candidate) => candidate !== step);
              set({ buildHistory: history.flatMap((steps, i) => i !== groupIndex ? [steps] : remaining.length ? [remaining] : []) });
              redo.unshift(step.edit);
            }
            // The daemon's latest edit might come from a different client. Stop at the first mismatch.
            if (undone.undoId !== expectedUndoId) break;
          }
        } catch (error) {
          if (scopeActive()) reportError(error);
        }
        if (!scopeActive()) return;
        if (redo.length > 0) set((state) => ({ redoStack: [...state.redoStack, redo] }));
        try {
          await refreshSnapshot(
            origin,
            undefined,
            undidAny && beforeUndoSig.length > 0
              ? (candidate) => snapshotLayoutSignature(candidate) === beforeUndoSig
              : undefined,
          );
        } catch (error) {
          if (scopeActive()) reportError(error);
        }
      });
    },

    redoBuild: async () => {
      let origin: ScopeOrigin;
      try {
        origin = captureScopeOrigin(get);
      } catch (error) {
        reportError(error);
        return;
      }
      await writeQueue.enqueue(scopeKeyFor(origin), async () => {
        if (!isScopeOriginActive(get, origin)) return;
        const edits = get().redoStack.at(-1);
        if (!edits) return;
        const { committedChunks: committed } = await applyGroup(origin, edits, true);
        if (committed > 0 && isScopeOriginActive(get, origin)) {
          set((state) => ({
            redoStack: [...state.redoStack.slice(0, -1), ...(committed < edits.length ? [edits.slice(committed)] : [])],
          }));
        }
      });
    },
  };
}
