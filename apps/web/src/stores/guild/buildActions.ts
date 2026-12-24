/**
 * Build Mode: place / move / rotate, anchor orphaning to Project Storage, and undo / redo. Room edits show at once
 * through `BuildOverlay` and reach the daemon in order behind them; only a refusal takes one back.
 */
import type { AxialRotation, BuildUndoEntry, CampusLayoutExport, CampusSnapshot, TownObject, WallSide } from "@acr/shared-types";
import { COIN_MINT_ASSET_ID } from "@acr/shared-types";

import type { BuildPlacementPreview } from "../../campus/types";
import { cellKey, nextRot } from "../../campus/IsoMath";
import { isWallSlot, isWallStyle, wallEditFor } from "../../campus/wallStyles";
import { type AllowedFloorTileKind, catalogItemFor, isAllowedFloorTileKind } from "../../features/build-mode/buildCatalog";
import { layoutImportDiff } from "../../features/build-mode/layoutDiff";
import { MAX_LAYOUT_BATCH_EDITS, MAX_LAYOUT_TILES } from "../../features/build-mode/layoutLimits";
import { translateCurrent } from "../../i18n";
import type { BuildEditRequest } from "../../services";
import { DaemonClientError, assertValidProjectName, isProjectAnchorKind, randomId, toDaemonClientError } from "../../services";
import { pushToast } from "../../ui";
import { useCoinStore } from "../coinStore";
import { type BuildOverlay, snapshotLayoutSignature } from "./buildOverlay";
import type { GuildGet, GuildSet, ScopeOrigin } from "./support";
import { captureScopeOrigin, isScopeOriginActive, reportError } from "./support";
import type {
  BuildChunksOutcome,
  BuildHistoryStep,
  BuildSfxKind,
  GuildBuildActions,
  GuildStore,
  LayoutImportOutcome,
  PlannedBuildChunksOutcome,
  RedoBuildOutcome,
} from "./types";

function assertAxialRot(rot: number): AxialRotation {
  if (!Number.isInteger(rot) || rot < 0 || rot > 3) {
    throw new DaemonClientError("INVALID_INPUT", `rotation must be an integer in 0..=3, got ${String(rot)}`);
  }
  return rot as AxialRotation;
}

/** A purchase took coins from the total: one short note per user action. */
function notePurchase(undos: readonly BuildUndoEntry[]): void {
  const coins = undos.reduce((sum, undo) => sum + (undo.coinsSpent ?? 0), 0);
  if (coins > 0) pushToast({ tone: "success", title: translateCurrent("coins.spentToast", { coins }), replaceKey: "coins-spent" });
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
  private readonly counts = new Map<string, number>();

  enqueue<T>(scopeKey: string, task: () => Promise<T>): Promise<T> {
    this.counts.set(scopeKey, (this.counts.get(scopeKey) ?? 0) + 1);
    const prev = this.tails.get(scopeKey) ?? Promise.resolve();
    const run = prev.then(task, task);
    const finished = (): void => {
      const left = (this.counts.get(scopeKey) ?? 1) - 1;
      if (left > 0) this.counts.set(scopeKey, left);
      else this.counts.delete(scopeKey);
    };
    const tail = run.then(finished, finished);
    this.tails.set(scopeKey, tail);
    void tail.finally(() => {
      if (this.tails.get(scopeKey) === tail) {
        this.tails.delete(scopeKey);
      }
    });
    return run;
  }

  /** Tasks queued or running for `scopeKey`, the running one included. */
  size(scopeKey: string): number {
    return this.counts.get(scopeKey) ?? 0;
  }

  get activeScopeCount(): number {
    return this.tails.size;
  }
}

/** Place versus rotate-in-place, judged against the room as it was just before the edit. */
function sfxFor(edits: readonly BuildEditRequest[], before: CampusSnapshot | null): BuildSfxKind | null {
  const edit = edits[0];
  if (!edit) return null;
  if (edit.kind === "move_object") {
    const prior = before?.objects.find((object) => object.id === edit.objectId);
    const rotatedInPlace = prior !== undefined && prior.gx === edit.gx && prior.gz === edit.gz && prior.rot !== edit.rot;
    return rotatedInPlace ? "build_rotate" : "build_place";
  }
  return edit.kind === "place_object" || edit.kind === "set_tile" || edit.kind === "set_wall" || edit.kind === "remove_wall" || edit.kind === "batch"
    ? "build_place"
    : null;
}

/** The most edits an undo or redo shows before the daemon answers; a larger one waits for it. */
const MAX_SHOWN_EDITS = MAX_LAYOUT_BATCH_EDITS;

function countEdits(edits: readonly BuildEditRequest[]): number {
  return edits.reduce((total, edit) => total + (edit.kind === "batch" ? edit.edits.length : 1), 0);
}

/**
 * History steps that were whole-layout imports, keyed by their (synthetic) batch edit: a redo sends the
 * layout through `importCampusLayout` again, so it stays one atomic daemon transaction however large.
 */
const layoutImports = new WeakMap<BuildEditRequest, { layout: CampusLayoutExport; maxCoins: number }>();

interface UndoUnit {
  readonly forward: readonly BuildEditRequest[];
  readonly inverse: readonly BuildEditRequest[];
}

export function createBuildActions(set: GuildSet, get: GuildGet, overlay: BuildOverlay): GuildBuildActions {
  const writeQueue = new ScopedSerialQueue();
  /** Queued tasks per scope whose result is not shown ahead of the daemon: bulk edits, founding, a waiting undo. */
  const waitingTasks = new Map<string, number>();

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

  const enqueueWaiting = <T>(scopeKey: string, task: () => Promise<T>): Promise<T> => {
    waitingTasks.set(scopeKey, (waitingTasks.get(scopeKey) ?? 0) + 1);
    const finished = (): void => {
      const left = (waitingTasks.get(scopeKey) ?? 1) - 1;
      if (left > 0) waitingTasks.set(scopeKey, left);
      else waitingTasks.delete(scopeKey);
    };
    const run = writeQueue.enqueue(scopeKey, task);
    void run.then(finished, finished);
    return run;
  };

  const sfxPatch = (state: GuildStore, sfx: BuildSfxKind | null): Partial<GuildStore> =>
    sfx ? { buildSfx: { seq: (state.buildSfx?.seq ?? 0) + 1, kind: sfx } } : {};

  const showView = (view: CampusSnapshot, sfx: BuildSfxKind | null = null): void => {
    set((state) => ({
      snapshot: view,
      orphanedProjects: view.projects.filter((pod) => pod.orphanedAt !== null),
      ...sfxPatch(state, sfx),
    }));
  };

  /**
   * Read the daemon's snapshot after a commit. The first read can be one that began before the commit, so a read
   * that does not show every accepted edit yet (or fails the caller's own check) is made once more.
   */
  const refreshSnapshot = async (
    origin: ScopeOrigin,
    expectedFloorCells?: ReadonlyMap<string, AllowedFloorTileKind | null>,
    isStaleSnapshot?: (snapshot: CampusSnapshot) => boolean,
  ): Promise<void> => {
    const nextSnapshot = await fetchPostCommitSnapshot(
      () => origin.client.getCampusSnapshot(),
      expectedFloorCells,
      () => isScopeOriginActive(get, origin),
      (candidate) => isStaleSnapshot?.(candidate) === true || !overlay.showsCommitted(candidate),
    );
    if (!nextSnapshot || !isScopeOriginActive(get, origin)) return;
    overlay.settleCommitted();
    get().setSnapshot(nextSnapshot);
  };

  /**
   * After a `PRICE_CHANGED` refusal: read every input the price depends on again (the room, Creative Mode, the coin
   * total and the furniture owned), so the new total is not worked out from stale copies.
   */
  const refreshPricingInputs = async (origin: ScopeOrigin): Promise<void> => {
    const [, settings, coinState] = await Promise.all([
      refreshSnapshot(origin).catch(() => undefined),
      origin.client.getSettings().catch(() => null),
      origin.client.getCoinState().catch(() => null),
    ]);
    if (!isScopeOriginActive(get, origin)) return;
    if (coinState) useCoinStore.getState().applyState(coinState, origin.epoch);
    if (!settings) return;
    set((state) => {
      const held = state.confirmedSettings;
      if (held && settings.revision !== undefined && held.revision !== undefined && settings.revision < held.revision) return {};
      // The shown settings follow unless an edit of the user's own is still waiting on top of the confirmed ones.
      const followsConfirmed = state.settings === held || state.settings === null;
      return { confirmedSettings: settings, ...(followsConfirmed ? { settings } : {}) };
    });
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

  /**
   * Send one edit fenced to `(client, session, epoch)` and record its undo step; resolves whether the daemon took it.
   * `shownId` is its overlay entry when the room already shows it: a later queued edit then reads the daemon for
   * both. A failed read after the commit never rolls the commit back.
   */
  const applyEditInternal = async (
    edit: BuildEditRequest,
    origin: ScopeOrigin,
    { expectedFloorCells, shownId, onWriteError = reportError }: {
      expectedFloorCells?: ReadonlyMap<string, AllowedFloorTileKind>;
      shownId?: number;
      onWriteError?: (error: unknown) => void;
    } = {},
  ): Promise<boolean> => {
    if (!get().capabilities.buildEdit) {
      unsupported("build.title");
      return false;
    }
    if (!isScopeOriginActive(get, origin)) return false;
    try {
      validateEditRotations(edit);
      const undo = await origin.client.applyBuildEdit(edit);
      if (!isScopeOriginActive(get, origin)) return false;
      if (shownId !== undefined) overlay.commit(shownId);
      notePurchase([undo]);
      set((state) => ({
        buildHistory: [...state.buildHistory, [{ edit, undo }]],
        redoStack: [],
        ...sfxPatch(state, shownId === undefined ? sfxFor([edit], state.snapshot) : null),
      }));
    } catch (error) {
      if (isScopeOriginActive(get, origin)) onWriteError(error);
      return false;
    }
    if (shownId !== undefined && writeQueue.size(scopeKeyFor(origin)) > 1) return true;
    try {
      await refreshSnapshot(origin, expectedFloorCells);
    } catch (error) {
      // Edit is already committed on the daemon; surface refresh warning without rolling back success.
      if (isScopeOriginActive(get, origin)) reportError(error);
    }
    return true;
  };

  const runBuild = async <T>(fallback: T, task: (origin: ScopeOrigin) => Promise<T>): Promise<T> => {
    try {
      const origin = captureScopeOrigin(get);
      return await enqueueWaiting(scopeKeyFor(origin), async () => {
        if (!isScopeOriginActive(get, origin)) return fallback;
        return task(origin);
      });
    } catch (error) {
      reportError(error);
      return fallback;
    }
  };
  const applyEdit = (edit: BuildEditRequest): Promise<boolean> => runBuild(false, (origin) => applyEditInternal(edit, origin));

  /**
   * Take a shown entry back off the room. A refusal also drops later shown edits that needed it; a stroke that turned
   * out to change nothing keeps them (`dropDependents` false).
   */
  const takeBack = (id: number, dropDependents = true): void => {
    const view = overlay.fail(id, dropDependents);
    if (view) showView(view);
  };

  /** The daemon refused a shown edit: take it, and anything that needed it, back off the room. */
  const revertShown = async (id: number, origin: ScopeOrigin): Promise<void> => {
    takeBack(id);
    // The refusal can come from a change this room has not seen yet. A later queued edit reads the daemon anyway.
    if (writeQueue.size(scopeKeyFor(origin)) > 1) return;
    await refreshSnapshot(origin).catch(() => undefined);
  };

  const sendShown = async (id: number, edit: BuildEditRequest, origin: ScopeOrigin): Promise<void> => {
    if (!isScopeOriginActive(get, origin)) {
      overlay.discard(id);
      return;
    }
    if (overlay.takeDropped(id)) return;
    if (await applyEditInternal(edit, origin, { shownId: id })) return;
    if (isScopeOriginActive(get, origin)) await revertShown(id, origin);
    else overlay.discard(id);
  };

  /**
   * Show a room edit at once and send it behind the edits already queued. Resolves `true` as soon as it shows; a
   * refusal takes it back off the room with one error. An edit the local rules refuse is sent and awaited instead,
   * so the daemon has the last word.
   */
  const applyShown = (edit: BuildEditRequest): Promise<boolean> => {
    if (!get().capabilities.buildEdit) return Promise.resolve(unsupported("build.title"));
    let origin: ScopeOrigin;
    try {
      validateEditRotations(edit);
      origin = captureScopeOrigin(get);
    } catch (error) {
      reportError(error);
      return Promise.resolve(false);
    }
    const shown = get().snapshot;
    const added = shown ? overlay.add(shown, "edit", [edit]) : null;
    if (!added) return applyEdit(edit);
    showView(added.view, sfxFor([edit], shown));
    void writeQueue.enqueue(scopeKeyFor(origin), () => sendShown(added.id, edit, origin)).catch(reportError);
    return Promise.resolve(true);
  };

  const applyGroup = async (
    origin: ScopeOrigin,
    edits: readonly BuildEditRequest[],
    options: { keepRedo?: boolean; shownId?: number | undefined; priceChanged?: { hit: boolean } } = {},
  ): Promise<BuildChunksOutcome> => {
    const { keepRedo = false, shownId, priceChanged } = options;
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
        const imported = layoutImports.get(edit);
        const undo = imported ? await origin.client.importCampusLayout(imported.layout, imported.maxCoins) : await origin.client.applyBuildEdit(edit);
        steps.push({ edit, undo });
      } catch (error) {
        if (priceChanged && toDaemonClientError(error).code === "PRICE_CHANGED") {
          // Not an error to show: the caller recomputes the total and asks again.
          priceChanged.hit = true;
        } else if (scopeActive()) reportError(error);
        stopped = "chunk_failed";
        break;
      }
    }
    if (scopeActive() && shownId !== undefined) {
      // A shown group stays only when all of it went through; otherwise the read below shows what did.
      if (stopped === null && steps.length === edits.length) overlay.commit(shownId);
      else takeBack(shownId);
    }
    if (scopeActive() && steps.length > 0) {
      notePurchase(steps.map(({ undo }) => undo));
      set((state) => ({
        buildHistory: [...state.buildHistory, steps],
        redoStack: keepRedo ? state.redoStack : [],
        ...sfxPatch(state, shownId === undefined ? sfxFor(steps.map(({ edit }) => edit), state.snapshot) : null),
      }));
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
        // Plan against what the daemon holds now, without edits that are shown but queued behind this one.
        const snapshot = overlay.confirmedView() ?? get().snapshot;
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

  const importLayout: GuildBuildActions["importLayout"] = async (planForSnapshot) =>
    runBuild<LayoutImportOutcome>({ committed: false, stopped: "scope_changed" }, async (origin) => {
      // Plan against what the daemon holds now, without edits that are shown but queued behind this one.
      const snapshot = overlay.confirmedView() ?? get().snapshot;
      if (!snapshot) return { committed: false, stopped: "invalid" };
      const plan = planForSnapshot(snapshot);
      if (!plan) return { committed: false, stopped: "invalid" };
      if (plan.edits.length === 0) return { committed: false, stopped: null };
      if (!get().capabilities.buildEdit) {
        unsupported("build.title");
        return { committed: false, stopped: "chunk_failed" };
      }
      const edit: BuildEditRequest = { kind: "batch", label: plan.label, edits: [...plan.edits] };
      layoutImports.set(edit, { layout: plan.layout, maxCoins: plan.maxCoins });
      const priceChanged = { hit: false };
      const outcome = await applyGroup(origin, [edit], { priceChanged });
      if (priceChanged.hit && isScopeOriginActive(get, origin)) {
        // The room or the prices moved since the total was confirmed: read the room again before re-asking.
        await refreshPricingInputs(origin);
      }
      return { committed: outcome.committedChunks > 0, stopped: outcome.stopped, ...(priceChanged.hit ? { priceChanged: true } : {}) };
    });

  const paintFloorCells = async (cells: ReadonlyArray<{ gx: number; gz: number }>, tileKind: string): Promise<boolean> => {
    if (!isAllowedFloorTileKind(tileKind)) {
      reportError(new DaemonClientError("INVALID_INPUT", `tileKind \`${tileKind}\` is not an allowed floor tile`));
      return false;
    }
    const kind: AllowedFloorTileKind = tileKind;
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

    /** Cells that have floor in `snapshot` and would change. */
    const changedOn = (snapshot: CampusSnapshot | null): Array<{ gx: number; gz: number; key: string }> => {
      const tiles = new Map((snapshot?.tiles ?? []).map((tile) => [cellKey(tile.gx, tile.gz), tile]));
      return candidateCells.filter((cell) => {
        const tile = tiles.get(cell.key);
        return tile !== undefined && (tile.tileKind !== kind || tile.variant !== null);
      });
    };
    const strokeEdit = (strokeCells: ReadonlyArray<{ gx: number; gz: number }>): BuildEditRequest => {
      const [only] = strokeCells;
      if (only && strokeCells.length === 1) {
        return { kind: "set_tile", tile: { gx: only.gx, gz: only.gz, tileKind: kind, variant: null } };
      }
      const brushItem = catalogItemFor(kind);
      return {
        kind: "batch",
        label: `Paint ${brushItem ? translateCurrent(brushItem.labelKey) : kind} (${strokeCells.length})`,
        edits: strokeCells.map((cell) => ({
          kind: "set_tile" as const,
          tile: { gx: cell.gx, gz: cell.gz, tileKind: kind, variant: null },
        })),
      };
    };

    const shown = get().snapshot;
    const showCells = changedOn(shown);
    const added = shown && showCells.length > 0 ? overlay.add(shown, "edit", [strokeEdit(showCells)]) : null;
    if (added) showView(added.view, "build_place");

    let result = false;
    const run = async (): Promise<void> => {
      if (!isScopeOriginActive(get, origin)) {
        if (added) overlay.discard(added.id);
        return;
      }
      if (added && overlay.takeDropped(added.id)) return;
      // Compare with what the daemon holds once the edits before this stroke land, never with the room as shown.
      const sendCells = changedOn(overlay.confirmedView() ?? get().snapshot);
      if (sendCells.length === 0) {
        result = true;
        if (added) takeBack(added.id, false);
        return;
      }
      const expected = new Map<string, AllowedFloorTileKind>(sendCells.map((cell) => [cell.key, kind]));
      if (await applyEditInternal(strokeEdit(sendCells), origin, { expectedFloorCells: expected, shownId: added?.id })) {
        result = true;
        return;
      }
      if (!added) return;
      if (isScopeOriginActive(get, origin)) await revertShown(added.id, origin);
      else overlay.discard(added.id);
    };

    // A stroke that changes nothing in the room as shown may still change the daemon's floor (an undo is queued
    // ahead of it, say), so it is still sent; it just waits for the answer instead of showing first.
    if (added) {
      void writeQueue.enqueue(originScopeKey, run).catch(reportError);
      return true;
    }
    await enqueueWaiting(originScopeKey, run);
    return result;
  };

  const paintFloorTile = async (gx: number, gz: number, tileKind: string): Promise<boolean> => {
    if (!isAllowedFloorTileKind(tileKind)) {
      reportError(new DaemonClientError("INVALID_INPUT", `tileKind \`${tileKind}\` is not an allowed floor tile`));
      return false;
    }
    return paintFloorCells([{ gx, gz }], tileKind);
  };

  const paintWall = async (side: WallSide, slot: number, style: string): Promise<boolean> => {
    if (!isWallStyle(style) || !isWallSlot(slot)) {
      reportError(new DaemonClientError("INVALID_INPUT", `wall style \`${style}\` slot ${slot} is not allowed`));
      return false;
    }
    const edit = wallEditFor(get().snapshot?.walls, side, slot, style);
    return edit ? applyShown(edit) : false;
  };

  const findObject = (objectId: string): TownObject | null =>
    get().snapshot?.objects.find((object) => object.id === objectId) ?? null;

  /**
   * Undo and redo as they will stand once every shown edit reaches the daemon, so Ctrl+Z can show its result at
   * once. `null` while a queued task that is not shown (a bulk edit, founding, a waiting undo) makes that unknown.
   */
  const plannedHistory = (scopeKey: string): { undo: UndoUnit[]; redo: (readonly BuildEditRequest[])[] } | null => {
    if ((waitingTasks.get(scopeKey) ?? 0) > 0) return null;
    const { buildHistory, redoStack } = get();
    const undo: UndoUnit[] = buildHistory.map((steps) => ({
      forward: steps.map(({ edit }) => edit),
      inverse: steps.map((step) => step.undo.inverse).reverse(),
    }));
    const redo: (readonly BuildEditRequest[])[] = [...redoStack];
    for (const entry of overlay.pending) {
      if (entry.kind === "undo") {
        const unit = undo.pop();
        if (unit) redo.push(unit.forward);
        continue;
      }
      if (entry.kind === "redo") redo.pop();
      else redo.length = 0;
      undo.push({ forward: entry.edits, inverse: entry.inverse });
    }
    return { undo, redo };
  };

  const hasAnchor = (projectId: string): boolean => get().snapshot?.objects.some(
    (object) => object.projectId === projectId && isProjectAnchorKind(object.kind),
  ) === true;

  const abandonPendingFounding = async (origin: ScopeOrigin): Promise<"removed" | "placed" | "pending"> => {
    const pending = get().pendingFoundedPod;
    if (!pending) return "removed";
    try {
      await origin.client.abandonProjectPod(pending.pod.id);
    } catch (error) {
      if (!isScopeOriginActive(get, origin)) return "pending";
      try {
        await refreshSnapshot(origin);
      } catch {
        return "pending";
      }
      if (!isScopeOriginActive(get, origin)) return "pending";
      if (hasAnchor(pending.pod.id)) return "placed";
      if (get().snapshot?.projects.some((pod) => pod.id === pending.pod.id) !== false) return "pending";
    }
    if (!isScopeOriginActive(get, origin)) return "pending";
    set({ pendingFoundedPod: null });
    await refreshSnapshot(origin, undefined, (snapshot) => snapshot.projects.some((pod) => pod.id === pending.pod.id))
      .catch(() => undefined);
    return "removed";
  };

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
        ? {
            kind: "move_object",
            objectId: preview.movingObjectId,
            gx: preview.gx,
            gz: preview.gz,
            rot,
            ...(preview.stationKind === "rug_pod" && preview.rugSize ? { rugSize: preview.rugSize } : {}),
          }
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
      return applyShown(edit);
    },

    paintFloorTile,

    paintWall,

    applyBuildBatch: async (label, edits) => {
      if (edits.length === 0) return false;
      return applyShown({ kind: "batch", label, edits: [...edits] });
    },

    applyBuildChunks,

    applyPlannedBuildChunks,
    importLayout,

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

    foundProjectPod: (draft, preview, draftId, clientRequestId) => runBuild<Awaited<ReturnType<GuildBuildActions["foundProjectPod"]>>>(null, async (origin) => {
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
        if (pod) {
          await refreshSnapshot(origin);
          if (!isScopeOriginActive(get, origin)) return null;
          if (hasAnchor(pod.id)) {
            set({ pendingFoundedPod: null });
            void get().refreshWhiteboard(pod.id);
            return { pod, placed: true };
          }
          if (get().snapshot?.projects.some((project) => project.id === pod?.id) === false) {
            set({ pendingFoundedPod: null });
            return { pod: null, placed: false };
          }
        } else {
          assertValidProjectName(draft.name);
          pod = await origin.client.createProjectPod(draft, clientRequestId ?? stableDraftId);
          if (!isScopeOriginActive(get, origin)) return null;
          set({ pendingFoundedPod: { draftId: stableDraftId, pod } });
        }
        let placementError: unknown;
        const placed = await applyEditInternal({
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
        }, origin, { onWriteError: (error) => { placementError = error; } });
        if (!isScopeOriginActive(get, origin)) return null;
        if (!placed) {
          const rollback = await abandonPendingFounding(origin);
          if (!isScopeOriginActive(get, origin)) return null;
          if (rollback !== "placed") {
            const title = translateCurrent(rollback === "removed" ? "projectSetup.placementFailed" : "projectSetup.placementPending");
            pushToast({ tone: "danger", title,
              ...(placementError === undefined ? {} : { message: toDaemonClientError(placementError).message }),
            });
            return rollback === "removed" ? { pod: null, placed: false } : null;
          }
        }
        set({ pendingFoundedPod: null });
        void get().refreshWhiteboard(pod.id);
        return { pod, placed: true };
      } catch (error) {
        if (isScopeOriginActive(get, origin)) reportError(error);
        return null;
      }
    }),

    abandonPendingFounding: () => runBuild(false, async (origin) => {
      const outcome = await abandonPendingFounding(origin);
      if (!isScopeOriginActive(get, origin)) return false;
      if (outcome === "placed") set({ pendingFoundedPod: null });
      if (outcome === "pending") pushToast({ tone: "warning", title: translateCurrent("projectSetup.placementPending") });
      return outcome !== "pending";
    }),

    rotateObject: async (objectId) => {
      const object = findObject(objectId);
      if (!object) return;
      await applyShown({ kind: "move_object", objectId, gx: object.gx, gz: object.gz, rot: nextRot(object.rot) });
    },

    orphanDesk: async (objectId) => {
      const object = findObject(objectId);
      // The Coin Mint moves and rotates but is never removed.
      if (!object || object.assetId === COIN_MINT_ASSET_ID) return;
      await applyShown({ kind: "remove_object", objectId });
    },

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
      const scopeKey = scopeKeyFor(origin);
      const scopeActive = () => isScopeOriginActive(get, origin);
      // Show the undo at once when its result is known: the daemon takes back whole groups, and nothing whose
      // result is unknown is queued before it.
      const { capabilities, snapshot: shown } = get();
      const unit = capabilities.buildEdit && capabilities.compoundUndo === true ? plannedHistory(scopeKey)?.undo.at(-1) : undefined;
      const added = unit && shown && countEdits(unit.inverse) <= MAX_SHOWN_EDITS ? overlay.add(shown, "undo", unit.inverse) : null;
      if (added) showView(added.view);
      const run = async (): Promise<void> => {
        if (!scopeActive()) {
          if (added) overlay.discard(added.id);
          return;
        }
        // The edit it would take back was refused, so there is nothing of it to undo.
        if (added && overlay.takeDropped(added.id)) return;
        if (!get().capabilities.buildEdit) {
          if (added) takeBack(added.id);
          unsupported("build.title");
          return;
        }
        const group = get().buildHistory.at(-1);
        const guarded = get().capabilities.compoundUndo === true;
        const last = (group?.length ?? 1) - 1;
        const redo: BuildEditRequest[] = [];
        const beforeUndoSig = snapshotLayoutSignature(overlay.confirmedView() ?? get().snapshot);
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
        if (!scopeActive()) {
          if (added) overlay.discard(added.id);
          return;
        }
        if (redo.length > 0) set((state) => ({ redoStack: [...state.redoStack, redo] }));
        if (added) {
          if (undidAny) overlay.commit(added.id);
          else takeBack(added.id);
          if (writeQueue.size(scopeKey) > 1) return;
        }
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
      };
      await (added ? writeQueue.enqueue(scopeKey, run) : enqueueWaiting(scopeKey, run));
    },

    redoBuild: async (options = {}) => {
      let origin: ScopeOrigin;
      try {
        origin = captureScopeOrigin(get);
      } catch (error) {
        reportError(error);
        return {};
      }
      let outcome: RedoBuildOutcome = {};
      const scopeKey = scopeKeyFor(origin);
      const { capabilities, snapshot: shown } = get();
      const { confirmed } = options;
      const planned = capabilities.buildEdit ? plannedHistory(scopeKey)?.redo.at(-1) : undefined;
      // A confirmation is for one redo group: once another undo or redo moved it off the top, nothing is shown.
      const showable = planned && (!confirmed || planned === confirmed.group) ? planned : undefined;
      const added = showable && shown && countEdits(showable) <= MAX_SHOWN_EDITS ? overlay.add(shown, "redo", showable) : null;
      if (added && showable) showView(added.view, sfxFor(showable, shown));
      const run = async (): Promise<void> => {
        if (!isScopeOriginActive(get, origin)) {
          if (added) overlay.discard(added.id);
          return;
        }
        if (added && overlay.takeDropped(added.id)) return;
        const edits = get().redoStack.at(-1);
        // A confirmed total applies only to the group it was asked for; a different one on top is left alone.
        if (!edits || (confirmed && edits !== confirmed.group)) {
          if (added) takeBack(added.id);
          return;
        }
        // A redone layout import is priced like a fresh one: a refusal asks the caller to confirm the new total.
        const imported = edits.find((edit) => layoutImports.has(edit));
        const importMeta = imported ? layoutImports.get(imported) : undefined;
        if (imported && importMeta && confirmed) {
          layoutImports.set(imported, { ...importMeta, maxCoins: confirmed.maxCoins });
        }
        const priceChanged = { hit: false };
        const { committedChunks: committed } = await applyGroup(origin, edits, {
          keepRedo: true,
          shownId: added?.id,
          ...(imported ? { priceChanged } : {}),
        });
        if (priceChanged.hit && importMeta && isScopeOriginActive(get, origin)) {
          await refreshPricingInputs(origin);
          // The daemon settles the saved layout against the room as it is now, not the edits of the first import.
          const room = overlay.confirmedView() ?? get().snapshot;
          if (room && isScopeOriginActive(get, origin)) {
            outcome = { priceChanged: { edits: layoutImportDiff(room, importMeta.layout), room, group: edits } };
          }
        }
        if (added && !isScopeOriginActive(get, origin)) overlay.discard(added.id);
        if (committed > 0 && isScopeOriginActive(get, origin)) {
          set((state) => ({
            redoStack: [...state.redoStack.slice(0, -1), ...(committed < edits.length ? [edits.slice(committed)] : [])],
          }));
        }
      };
      await (added ? writeQueue.enqueue(scopeKey, run) : enqueueWaiting(scopeKey, run));
      return outcome;
    },
  };
}
