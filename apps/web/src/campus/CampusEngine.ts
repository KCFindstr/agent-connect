/**
 * `CampusEngine` — owns the PixiJS v8 `Application` and orchestrates every campus subsystem.
 * React never sees a Pixi object: it talks to the engine through this imperative API, typed
 * callbacks and the React-free `OverlayChannel`.
 */
// Must load before `Application.init`: installs Pixi's CSP-compatible (no `new Function` / `eval`)
// shader & uniform-sync implementations so the packaged Tauri `script-src 'self'` CSP can run it (P0-01).
import "pixi.js/unsafe-eval";

import type { ObjectId, ProjectId, SeatId } from "@agc/shared-types";
import { Application, Container, type Ticker } from "pixi.js";

import { isCanvasHotkeyAllowed } from "../hooks";
import { AssetPackLoader, isLoaderDestroyedError, type LoadedAssetPack } from "./AssetPackLoader";
import { BuildGhost, type GhostPodSnap } from "./BuildGhost";
import { CameraController } from "./CameraController";
import { CharacterLayer } from "./CharacterLayer";
import { DEFAULT_CONTACT_SHADOW } from "./constants";
import { FurnitureLayer, type PodTablePlacement } from "./FurnitureLayer";
import { buildOccupancy, itemCells, resolveItemSpec, validatePlacement } from "./furnitureGeometry";
import { InputRouter } from "./InputRouter";
import {
  DEFAULT_ISO,
  boundsContainTile,
  cellKey,
  computeOffscreenEdgeArrow,
  createIsoProjection,
  gridToWorld,
  isPointInViewport,
  worldToScreen,
  worldToTile,
  type IsoProjection,
} from "./IsoMath";
import { LightingOverlay } from "./LightingOverlay";
import { OverlayChannel } from "./OverlayChannel";
import { buildOverlayItems } from "./overlayProjection";
import { parseHexColor, resolveCampusPalette, type CampusPalette } from "./palette";
import { PaperAirplaneFx, type FxSeatLocator } from "./PaperAirplaneFx";
import {
  computePodLayouts,
  computeSeatHome,
  indexScene,
  isStationCompatible,
  type PodLayout,
  type SceneIndex,
  type SeatHome,
} from "./sceneModel";
import { clampFrameDt } from "./SpringPhysics";
import { TileMapLayer } from "./TileMapLayer";
import {
  EMPTY_CAMPUS_SELECTION,
  type AssetLoadReport,
  type BuildModeState,
  type BuildPlacementDraft,
  type BuildPlacementPreview,
  type CampusActionCallbacks,
  type CampusDropTarget,
  type CampusEngineCommand,
  type CampusHitResult,
  type CampusSceneState,
  type CameraBookmark,
  type CharacterDragSource,
  type ExternalDragPayload,
  type LightingMood,
  type MentionSpotlightTarget,
  type MinimapMarker,
  type MinimapState,
  type OverlayAnchor,
  type PaperAirplaneFlight,
  type RendererStatus,
  type Vec2,
  type WorldRect,
} from "./types";

export interface CampusEngineOptions {
  callbacks?: CampusActionCallbacks;
  lightingMood?: LightingMood;
  reduceMotion?: boolean;
}

interface EngineLayers {
  world: Container;
  tileMap: TileMapLayer;
  highlightRoot: Container;
  shadowRoot: Container;
  worldStage: Container;
  furniture: FurnitureLayer;
  characters: CharacterLayer;
  ghost: BuildGhost;
  fx: PaperAirplaneFx;
  lighting: LightingOverlay;
  dragRoot: Container;
}

/** The held character hangs slightly below the pointer (PoC `dragScreenPos = pointer + 36`). */
const DRAG_HANG_OFFSET_PX = 36;
const CAMERA_NOTIFY_INTERVAL_S = 0.1;
/** Minimap refresh cadence while something actually changed (event-driven, never polled). */
const MINIMAP_NOTIFY_INTERVAL_S = 0.25;
const HIDDEN_ANCHOR: Readonly<OverlayAnchor> = Object.freeze({ x: 0, y: 0, visible: false, angleRad: 0 });

export class CampusEngine {
  /** DOM overlay feed (items + per-frame anchors). */
  readonly overlay = new OverlayChannel();

  private app: Application | null = null;
  private host: HTMLElement | null = null;
  private readonly palette: CampusPalette;
  private readonly loader: AssetPackLoader;
  private pack: LoadedAssetPack | null = null;
  private proj: IsoProjection = DEFAULT_ISO;
  private layers: EngineLayers | null = null;
  private readonly camera = new CameraController();
  private input: InputRouter | null = null;
  private resizeObserver: ResizeObserver | null = null;
  private readonly cleanups: Array<() => void> = [];

  private callbacks: CampusActionCallbacks;
  private scene: CampusSceneState = { snapshot: null, selection: EMPTY_CAMPUS_SELECTION, activityHints: {} };
  private index: SceneIndex = indexScene(null);
  private podLayouts: PodLayout[] = [];
  private podTables: PodTablePlacement[] = [];
  private mood: LightingMood;
  private reduceMotion: boolean;
  private build: BuildModeState = { enabled: false, draft: null };
  private localDraft: BuildPlacementDraft | null = null;
  private buildPreview: BuildPlacementPreview | null = null;
  private objectDragId: ObjectId | null = null;
  private lastPointer: Vec2 | null = null;
  private hoverSignature = "";
  private rightInsetPx = 0;
  private mention: MentionSpotlightTarget | null = null;
  private status: RendererStatus = "booting";
  private destroyed = false;
  private sizedOnce = false;
  private cameraNotifyTimer = 0;
  private cameraDirty = false;
  private dragSource: CharacterDragSource | null = null;
  /** Monotonic context-loss generation: a restore only publishes if no newer loss happened (P1-12). */
  private contextGen = 0;
  private contextLost = false;
  /** Reused per-frame overlay anchors (zero per-tick Map / object allocation, P2-01). */
  private readonly overlayFrame = new Map<string, OverlayAnchor>();
  private readonly overlayStamp = new Map<string, number>();
  private frameStamp = 0;
  private readonly minimapListeners = new Set<() => void>();
  private minimapDirty = true;
  private minimapTimer = 0;
  private dragCompat: Map<ObjectId, boolean> | null = null;
  private externalDragCleanup: (() => void) | null = null;

  constructor(options: CampusEngineOptions = {}) {
    this.callbacks = options.callbacks ?? {};
    this.mood = options.lightingMood ?? "morning";
    this.reduceMotion = options.reduceMotion ?? false;
    this.palette = resolveCampusPalette();
    this.loader = new AssetPackLoader(this.palette);
  }

  get rendererStatus(): RendererStatus {
    return this.status;
  }

  get assetReport(): AssetLoadReport | null {
    return this.pack?.report ?? null;
  }

  // ── lifecycle ─────────────────────────────────────────────────────────────

  async mount(host: HTMLElement): Promise<void> {
    if (this.app || this.destroyed) return;
    this.host = host;
    this.setStatus("booting");
    const app = new Application();
    try {
      await app.init({
        width: Math.max(1, host.clientWidth),
        height: Math.max(1, host.clientHeight),
        antialias: true,
        autoDensity: true,
        resolution: Math.min(window.devicePixelRatio || 1, 2),
        backgroundAlpha: 0,
        preference: "webgl",
      });
    } catch (error) {
      try {
        app.destroy({ removeView: true }, { children: true });
      } catch {
        // A half-initialized renderer may not be destroyable; nothing else references it.
      }
      if (!this.destroyed) this.setStatus("failed");
      throw error;
    }
    if (this.destroyed) {
      app.destroy({ removeView: true }, { children: true });
      return;
    }
    this.app = app;
    const canvas = app.canvas;
    canvas.style.display = "block";
    canvas.style.touchAction = "none";
    canvas.tabIndex = -1;
    host.appendChild(canvas);
    // Before the (slow) asset preload: a context loss during loading must be observed and fenced.
    this.cleanups.push(this.attachContextHandlers(canvas));

    try {
      const pack = await this.loader.load();
      if (this.destroyed) return;
      this.pack = pack;
      this.proj = createIsoProjection(pack.furniture.projection.tileWidthPx, pack.furniture.projection.tileHeightPx);
      this.layers = this.buildLayers(app, pack);

      this.input = new InputRouter(canvas, this.camera, this.inputHandlers());
      this.cleanups.push(this.camera.attachKeyboard(window), this.attachHotkeys());
      this.resizeObserver = new ResizeObserver(() => this.handleResize());
      this.resizeObserver.observe(host);
      this.handleResize();

      this.layers.lighting.setMood(this.mood, true);
      this.layers.tileMap.setLightingMood(this.mood);
      this.layers.tileMap.setBuildMode(this.build.enabled);
      this.layers.fx.setMentionTarget(this.mention);
      this.applyReduceMotion();
      this.applyScene();
      this.camera.resetView(true);
      app.ticker.add(this.tick);
      if (this.contextLost) {
        // Lost while loading: stay parked until `webglcontextrestored` rebuilds the graphics.
        app.ticker.stop();
        this.setStatus("context_lost");
      } else {
        this.setStatus("ready");
      }
      this.callbacks.onAssetsReady?.(pack.report);
    } catch (error) {
      if (isLoaderDestroyedError(error) || this.destroyed) return;
      this.teardownPartialMount();
      this.setStatus("failed");
      throw error;
    }
  }

  /** Undo whatever a failed `mount()` already created so a later remount starts clean. */
  private teardownPartialMount(): void {
    this.input?.destroy();
    this.input = null;
    this.resizeObserver?.disconnect();
    this.resizeObserver = null;
    for (const cleanup of this.cleanups.splice(0)) cleanup();
    const app = this.app;
    if (app) {
      app.ticker.remove(this.tick);
      this.destroyLayers();
      app.destroy({ removeView: true }, { children: true });
    }
    this.layers = null;
    this.pack = null;
    this.app = null;
  }

  private destroyLayers(): void {
    const layers = this.layers;
    if (!layers) return;
    layers.characters.destroy();
    layers.furniture.destroy();
    layers.tileMap.destroy();
    layers.fx.destroy();
    layers.ghost.destroy();
    layers.lighting.destroy();
    this.layers = null;
  }

  /** Notified (throttled) when the minimap's camera, scene, or character positions change. */
  subscribeMinimap(listener: () => void): () => void {
    this.minimapListeners.add(listener);
    return () => {
      this.minimapListeners.delete(listener);
    };
  }

  destroy(): void {
    if (this.destroyed) return;
    this.destroyed = true;
    this.cancelExternalDrag();
    this.input?.destroy();
    this.input = null;
    this.resizeObserver?.disconnect();
    this.resizeObserver = null;
    for (const cleanup of this.cleanups.splice(0)) cleanup();
    const app = this.app;
    if (app) {
      app.ticker.remove(this.tick);
      this.destroyLayers();
      app.destroy({ removeView: true }, { children: true });
    }
    this.layers = null;
    this.app = null;
    this.loader.destroy();
    this.minimapListeners.clear();
    this.overlayFrame.clear();
    this.overlayStamp.clear();
    this.overlay.clear();
  }

  // ── imperative API ────────────────────────────────────────────────────────

  setCallbacks(callbacks: CampusActionCallbacks): void {
    this.callbacks = callbacks;
  }

  setSceneState(state: CampusSceneState): void {
    this.scene = state;
    this.applyScene();
  }

  setLightingMood(mood: LightingMood): void {
    this.mood = mood;
    this.layers?.lighting.setMood(mood, this.reduceMotion);
    this.layers?.tileMap.setLightingMood(mood);
  }

  setReduceMotion(reduce: boolean): void {
    this.reduceMotion = reduce;
    this.applyReduceMotion();
  }

  setBuildMode(state: BuildModeState): void {
    this.build = state;
    if (!state.enabled) this.localDraft = null;
    this.layers?.tileMap.setBuildMode(state.enabled);
    this.layers?.furniture.setMovingObject(this.activeDraft()?.movingObjectId ?? null);
    this.refreshBuildPreview();
  }

  /** Width of a right-side drawer covering the canvas (auto-pan + edge-arrow clamp). */
  setRightInset(px: number): void {
    this.rightInsetPx = Math.max(0, px);
  }

  setMentionTarget(target: MentionSpotlightTarget | null): void {
    this.mention = target;
    const layers = this.layers;
    if (!layers) return;
    const previous = layers.fx.mentionTarget;
    layers.fx.setMentionTarget(target);
    if (target && target.seatId !== previous?.seatId && !this.reduceMotion) layers.characters.triggerHop(target.seatId);
    this.refreshOverlayItems();
  }

  launchPaperAirplane(fromSeatId: SeatId, toSeatId: SeatId): PaperAirplaneFlight | null {
    return this.layers?.fx.launch(fromSeatId, toSeatId, this.seatLocator) ?? null;
  }

  triggerCelebration(seatId: SeatId): void {
    this.layers?.characters.triggerCelebration(seatId);
  }

  focusSeat(seatId: SeatId, rightInsetPx: number = this.rightInsetPx): boolean {
    const anchor = this.layers?.characters.getSeatAnchor(seatId);
    if (!anchor) return false;
    this.camera.focusWorldPoint(anchor.feet.x, (anchor.feet.y + anchor.headTop.y) / 2, rightInsetPx);
    return true;
  }

  focusWorldPoint(wx: number, wy: number, rightInsetPx: number = this.rightInsetPx): void {
    this.camera.focusWorldPoint(wx, wy, rightInsetPx);
  }

  zoomBy(steps: number): void {
    this.camera.zoomBy(steps);
  }

  resetCamera(): void {
    this.camera.resetView(this.reduceMotion);
  }

  saveBookmark(id: string, label: string | null = null): CameraBookmark {
    return this.camera.saveBookmark(id, label);
  }

  goToBookmark(id: string): boolean {
    return this.camera.goToBookmark(id);
  }

  listBookmarks(): CameraBookmark[] {
    return this.camera.listBookmarks();
  }

  getMinimapState(): MinimapState {
    const layers = this.layers;
    const markers: MinimapMarker[] = [];
    for (const seat of this.index.seats) {
      const point = layers?.characters.getSeatGridPoint(seat.seatId);
      if (!point) continue;
      const pod = this.index.podsById.get(seat.projectId);
      markers.push({
        id: seat.seatId,
        kind: "seat",
        gx: point.gx,
        gz: point.gz,
        color: pod?.accentColor ?? "#c99342",
        selected: this.scene.selection.seatId === seat.seatId,
      });
    }
    for (const obj of this.index.objects) {
      const center = layers?.furniture.getObjectCenter(obj.id);
      if (!center) continue;
      markers.push({
        id: obj.id,
        kind: "object",
        gx: center.gx,
        gz: center.gz,
        color: (obj.projectId && this.index.podsById.get(obj.projectId)?.accentColor) || "#8b5e3c",
        selected: this.scene.selection.objectId === obj.id,
      });
    }
    return {
      gridBounds: this.index.bounds,
      viewportCorners: this.camera.viewportGridCorners(this.proj),
      zoom: this.camera.currentZoom,
      markers,
    };
  }

  /** Canvas-local CSS px hit test (topmost character → furniture → floor tile). */
  hitTestScreen(sx: number, sy: number): CampusHitResult | null {
    const layers = this.layers;
    if (!layers) return null;
    const world = this.camera.screenToWorld(sx, sy);
    const hit = layers.characters.hitTest(world.x, world.y) ?? layers.furniture.hitTestObject(world.x, world.y);
    if (hit) return hit;
    const tile = worldToTile(world.x, world.y, this.proj);
    return this.index.walkable.has(cellKey(tile.gx, tile.gz)) ? { kind: "tile", gx: tile.gx, gz: tile.gz } : null;
  }

  /** Begin a pointer-driven drag of a CrossPet from the bottom dock (window-level tracking). */
  startExternalDrag(payload: ExternalDragPayload, clientX: number, clientY: number): void {
    const layers = this.layers;
    if (!layers || this.status !== "ready") return;
    this.cancelExternalDrag();
    const local = this.clientToLocal(clientX, clientY);
    layers.characters.beginDockDrag(payload.family, this.dragWorldPoint(local));
    this.beginCharacterDrag({ kind: "dock", payload });
    const move = (e: PointerEvent): void => this.updateExternalDrag(e.clientX, e.clientY);
    const up = (e: PointerEvent): void => this.completeExternalDrag(e.clientX, e.clientY);
    const cancel = (): void => this.cancelExternalDrag();
    window.addEventListener("pointermove", move);
    window.addEventListener("pointerup", up);
    window.addEventListener("pointercancel", cancel);
    this.externalDragCleanup = () => {
      window.removeEventListener("pointermove", move);
      window.removeEventListener("pointerup", up);
      window.removeEventListener("pointercancel", cancel);
    };
  }

  updateExternalDrag(clientX: number, clientY: number): void {
    const local = this.clientToLocal(clientX, clientY);
    this.layers?.characters.moveDrag(this.dragWorldPoint(local), 0);
  }

  completeExternalDrag(clientX: number, clientY: number): void {
    const source = this.dragSource;
    const local = this.clientToLocal(clientX, clientY);
    const target = this.isInsideCanvas(clientX, clientY) ? this.dropTargetAt(local.x, local.y) : ({ kind: "none" } as const);
    this.externalDragCleanup?.();
    this.externalDragCleanup = null;
    this.layers?.characters.endDrag();
    this.endCharacterDrag();
    if (source?.kind === "dock") this.finishDrop(source, target);
  }

  cancelExternalDrag(): void {
    if (!this.externalDragCleanup) return;
    this.externalDragCleanup();
    this.externalDragCleanup = null;
    this.layers?.characters.endDrag();
    this.endCharacterDrag();
  }

  /** HTML5 drag-over: highlight compatible stations for a dock drag without a ghost. */
  previewExternalDrop(clientX: number, clientY: number): CampusDropTarget {
    if (!this.dragCompat) {
      this.dragCompat = this.computeCompatibility(null);
      this.layers?.furniture.setDragCompatibility(this.dragCompat);
    }
    const local = this.clientToLocal(clientX, clientY);
    return this.dropTargetAt(local.x, local.y);
  }

  /** HTML5 drop: resolve the target and report it. */
  dropExternalPayload(payload: ExternalDragPayload, clientX: number, clientY: number): void {
    this.dragCompat = this.computeCompatibility(payload.seatId ? this.index.seatsById.get(payload.seatId) ?? null : null);
    const local = this.clientToLocal(clientX, clientY);
    const target = this.dropTargetAt(local.x, local.y);
    this.endCharacterDrag();
    this.finishDrop({ kind: "dock", payload }, target);
  }

  /** HTML5 drag left the canvas without dropping. */
  clearExternalDropPreview(): void {
    if (!this.dragSource) this.endCharacterDrag();
  }

  dispatch(command: CampusEngineCommand): void {
    switch (command.kind) {
      case "focus_seat":
        this.focusSeat(command.seatId, command.rightInsetPx);
        return;
      case "focus_world_point":
        this.focusWorldPoint(command.wx, command.wy, command.rightInsetPx);
        return;
      case "zoom_by":
        this.zoomBy(command.steps);
        return;
      case "reset_camera":
        this.resetCamera();
        return;
      case "save_bookmark":
        this.saveBookmark(command.id, command.label ?? null);
        return;
      case "go_to_bookmark":
        this.goToBookmark(command.id);
        return;
      case "launch_paper_airplane":
        this.launchPaperAirplane(command.fromSeatId, command.toSeatId);
        return;
      case "trigger_celebration":
        this.triggerCelebration(command.seatId);
        return;
      case "set_mention_target":
        this.setMentionTarget(command.target);
        return;
    }
  }

  // ── construction ──────────────────────────────────────────────────────────

  private buildLayers(app: Application, pack: LoadedAssetPack): EngineLayers {
    const { furniture, rigs, artScale } = pack;
    const proj = this.proj;
    const palette = this.palette;
    const layerOrder = furniture.projection.layerOrder;
    const shadowSpec = furniture.projection.proceduralShadow;
    const shadow = {
      color: parseHexColor(shadowSpec.color) ?? DEFAULT_CONTACT_SHADOW.color,
      alpha: shadowSpec.alpha,
      enabled: shadowSpec.enabled,
    };

    const world = new Container({ label: "campus:world" });
    const highlightRoot = new Container({ label: "campus:highlights" });
    const shadowRoot = new Container({ label: "campus:shadows" });
    const worldStage = new Container({ label: "campus:stage", sortableChildren: true });
    const dragRoot = new Container({ label: "campus:drag" });
    const tileMap = new TileMapLayer({ loader: this.loader, furniture, proj, palette });
    const furnitureLayer = new FurnitureLayer({
      loader: this.loader,
      furniture,
      proj,
      artScale,
      palette,
      layerOrder,
      shadow,
      worldStage,
      shadowRoot,
      highlightRoot,
    });
    const characters = new CharacterLayer({
      loader: this.loader,
      rigs,
      proj,
      palette,
      layerOrder,
      shadow,
      worldStage,
      shadowRoot,
      dragRoot,
    });
    const ghost = new BuildGhost({ loader: this.loader, proj, artScale, palette });
    const fx = new PaperAirplaneFx(palette, this.loader.glowTexture);
    const lighting = new LightingOverlay(this.loader.glowTexture);

    world.addChild(
      tileMap.floorRoot,
      tileMap.wallRoot,
      highlightRoot,
      shadowRoot,
      worldStage,
      lighting.worldRoot,
      fx.root,
      ghost.root,
      dragRoot,
    );
    app.stage.addChild(world, lighting.screenRoot);
    app.stage.eventMode = "none";
    return { world, tileMap, highlightRoot, shadowRoot, worldStage, furniture: furnitureLayer, characters, ghost, fx, lighting, dragRoot };
  }

  private readonly seatLocator: FxSeatLocator = {
    anchor: (seatId) => this.layers?.characters.getSeatAnchor(seatId) ?? null,
    gridPoint: (seatId) => this.layers?.characters.getSeatGridPoint(seatId) ?? null,
  };

  // ── scene ─────────────────────────────────────────────────────────────────

  private applyScene(): void {
    const layers = this.layers;
    const pack = this.pack;
    if (!layers || !pack) return;
    const { furniture } = pack;
    this.index = indexScene(this.scene.snapshot);
    this.podLayouts = computePodLayouts(this.index, furniture);
    this.podTables = this.podLayouts.flatMap((p) => (p.tableTile ? [{ projectId: p.projectId, tile: p.tableTile }] : []));

    layers.tileMap.setTiles(this.index.tiles, this.index.bounds);
    layers.furniture.setObjects(this.index.objects, this.podTables);
    layers.tileMap.setPods(this.podLayouts, (id) => layers.furniture.getObjectCenter(id));
    layers.lighting.setGlowPoints(layers.furniture.glowPoints());

    const podById = new Map(this.podLayouts.map((p) => [p.projectId, p]));
    const loungeSlots = new Map<ProjectId, number>();
    const homes = new Map<SeatId, SeatHome>();
    for (const seat of this.index.seats) {
      const slot = loungeSlots.get(seat.projectId) ?? 0;
      const home = computeSeatHome(seat, this.index, furniture, podById, slot);
      if (!home.placement) loungeSlots.set(seat.projectId, slot + 1);
      homes.set(seat.seatId, home);
    }
    layers.characters.sync(this.index, homes);
    layers.characters.setSelection(this.scene.selection.seatId, this.scene.selection.subagent);
    layers.furniture.setSelectedObject(this.scene.selection.objectId);
    this.camera.setWorldBounds(this.worldBounds());
    this.refreshOverlayItems();
    this.refreshBuildPreview();
    this.minimapDirty = true;
  }

  private worldBounds(): WorldRect {
    const b = this.index.bounds;
    const left = gridToWorld(b.minGx, b.maxGz, 0, this.proj).x;
    const right = gridToWorld(b.maxGx, b.minGz, 0, this.proj).x;
    const top = gridToWorld(b.minGx, b.minGz, 0, this.proj).y - 210;
    const bottom = gridToWorld(b.maxGx, b.maxGz, 0, this.proj).y + 40;
    return { x: left, y: top, width: right - left, height: bottom - top };
  }

  private refreshOverlayItems(): void {
    this.overlay.setItems(buildOverlayItems(this.index, this.scene, this.layers?.fx.mentionTarget ?? null));
  }

  private applyReduceMotion(): void {
    const layers = this.layers;
    if (!layers) return;
    layers.tileMap.setReduceMotion(this.reduceMotion);
    layers.furniture.setReduceMotion(this.reduceMotion);
  }

  // ── frame ─────────────────────────────────────────────────────────────────

  private readonly tick = (ticker: Ticker): void => {
    const layers = this.layers;
    if (!layers || this.status !== "ready") return;
    const dt = clampFrameDt(ticker.elapsedMS / 1000);
    if (this.camera.update(dt, this.reduceMotion)) this.cameraDirty = true;
    this.camera.apply(layers.world);
    layers.tileMap.update(dt);
    layers.furniture.update(dt);
    layers.ghost.update(dt, this.reduceMotion);
    layers.characters.update(dt, { reduceMotion: this.reduceMotion, viewWorld: this.camera.viewWorldRect() });
    layers.fx.update(dt, {
      reduceMotion: this.reduceMotion,
      locate: this.seatLocator,
      screenToWorld: (x, y) => this.camera.screenToWorld(x, y),
    });
    layers.lighting.update(dt, this.reduceMotion);
    this.pushOverlayFrame();

    this.cameraNotifyTimer += dt;
    if (this.cameraDirty && this.cameraNotifyTimer >= CAMERA_NOTIFY_INTERVAL_S) {
      this.cameraDirty = false;
      this.minimapDirty = true;
      this.cameraNotifyTimer = 0;
      this.callbacks.onCameraChange?.(this.camera.viewState);
    }
    if (layers.characters.movedLastFrame) this.minimapDirty = true;
    this.minimapTimer += dt;
    if (this.minimapDirty && this.minimapListeners.size > 0 && this.minimapTimer >= MINIMAP_NOTIFY_INTERVAL_S) {
      this.minimapDirty = false;
      this.minimapTimer = 0;
      for (const listener of this.minimapListeners) listener();
    }
  };

  /** Write one anchor into the reused frame map (mutating the pooled object in place). */
  private writeAnchor(key: string, x: number, y: number, visible: boolean, angleRad: number): void {
    let anchor = this.overlayFrame.get(key);
    if (!anchor) {
      anchor = { x, y, visible, angleRad };
      this.overlayFrame.set(key, anchor);
    } else {
      anchor.x = x;
      anchor.y = y;
      anchor.visible = visible;
      anchor.angleRad = angleRad;
    }
    this.overlayStamp.set(key, this.frameStamp);
  }

  private pushOverlayFrame(): void {
    const layers = this.layers;
    if (!layers) return;
    this.frameStamp += 1;
    const cam = this.camera.transform;
    const viewportWidth = cam.viewportWidth;
    const viewportHeight = cam.viewportHeight;
    const viewport = { width: viewportWidth, height: viewportHeight };
    const place = (key: string, world: Vec2 | null, dx: number, dy: number): void => {
      if (!world) {
        this.writeAnchor(key, HIDDEN_ANCHOR.x, HIDDEN_ANCHOR.y, false, 0);
        return;
      }
      const p = worldToScreen(world.x, world.y, cam);
      const x = p.x + dx;
      const y = p.y + dy;
      this.writeAnchor(key, x, y, isPointInViewport({ x, y }, viewport, 48), 0);
    };
    for (const item of this.overlay.getItems()) {
      if (item.kind === "subagent_badge") {
        place(item.key, layers.characters.getSubagentAnchor(item.seatId, item.childId)?.headTop ?? null, 0, -2);
        continue;
      }
      const anchor = layers.characters.getSeatAnchor(item.seatId);
      switch (item.kind) {
        case "nameplate":
          place(item.key, anchor?.feet ?? null, 0, 10);
          break;
        case "bubble":
          place(item.key, anchor?.headTop ?? null, 0, -12);
          break;
        case "approval_seal":
          // Dock beside the character's head/shoulder, strictly below the speech bubble (`headTop - 12`).
          place(item.key, anchor?.headTop ?? null, 38, 34);
          break;
        case "edge_arrow": {
          const target = anchor ? worldToScreen(anchor.headTop.x, anchor.headTop.y, cam) : null;
          const arrow = target ? computeOffscreenEdgeArrow(target, viewport, { insetRight: this.rightInsetPx }) : null;
          if (arrow) this.writeAnchor(item.key, arrow.x, arrow.y, true, arrow.angleRad);
          else this.writeAnchor(item.key, 0, 0, false, 0);
          break;
        }
      }
    }
    // Drop anchors for overlay items that no longer exist (no allocation in the steady state).
    if (this.overlayFrame.size > this.overlay.getItems().length) {
      for (const [key, stamp] of this.overlayStamp) {
        if (stamp === this.frameStamp) continue;
        this.overlayStamp.delete(key);
        this.overlayFrame.delete(key);
      }
    }
    this.overlay.pushFrame(this.overlayFrame);
  }

  private handleResize(): void {
    const host = this.host;
    const app = this.app;
    if (!host || !app) return;
    const width = Math.max(1, Math.floor(host.clientWidth));
    const height = Math.max(1, Math.floor(host.clientHeight));
    app.renderer.resize(width, height);
    this.camera.setViewport(width, height);
    this.layers?.lighting.setViewport(width, height);
    if (!this.sizedOnce && width > 1 && height > 1) {
      this.sizedOnce = true;
      this.camera.resetView(true);
    }
  }

  // ── input ─────────────────────────────────────────────────────────────────

  private inputHandlers(): ConstructorParameters<typeof InputRouter>[2] {
    return {
      hitTest: (sx, sy) => this.hitTestScreen(sx, sy),
      isBuildPlacing: () => this.build.enabled && this.activeDraft() !== null && this.objectDragId === null,
      reduceMotion: () => this.reduceMotion,
      onHover: (sx, sy, hit) => this.handleHover(sx, sy, hit),
      onClick: (hit) => this.handleClick(hit),
      onDragStart: (hit, sx, sy) => this.handleDragStart(hit, sx, sy),
      onDragMove: (sx, sy, vx) => this.handleDragMove(sx, sy, vx),
      onDragEnd: (sx, sy, cancelled) => this.handleDragEnd(sx, sy, cancelled),
      onBuildMove: (sx, sy) => {
        this.lastPointer = { x: sx, y: sy };
        this.updateBuildPreview(sx, sy);
      },
      onBuildCommit: (sx, sy) => {
        this.updateBuildPreview(sx, sy);
        if (this.buildPreview?.valid) this.callbacks.onBuildPlace?.(this.buildPreview);
      },
    };
  }

  private handleHover(sx: number, sy: number, hit: CampusHitResult | null): void {
    this.lastPointer = sx < 0 ? null : { x: sx, y: sy };
    const signature = hit ? JSON.stringify(hit) : "";
    const canvas = this.app?.canvas;
    if (canvas) {
      const interactive = hit !== null && hit.kind !== "tile";
      canvas.style.cursor = this.build.enabled && this.activeDraft() ? "crosshair" : interactive ? "pointer" : "grab";
    }
    if (signature === this.hoverSignature) return;
    this.hoverSignature = signature;
    this.layers?.furniture.setHover(hit);
    this.callbacks.onHoverChange?.(hit);
  }

  private handleClick(hit: CampusHitResult | null): void {
    const cb = this.callbacks;
    if (this.build.enabled) {
      if (hit?.kind === "object") cb.onBuildPickUp?.(hit.objectId);
      return;
    }
    switch (hit?.kind) {
      case "seat":
        cb.onSelectSeat?.(hit.seatId);
        return;
      case "subagent":
        cb.onSelectSubagent?.(hit.parentSeatId, hit.childId);
        return;
      case "object":
        cb.onSelectObject?.(hit.objectId);
        cb.onInspectStation?.(hit.objectId);
        return;
      case "pod_table":
        cb.onOpenProjectTalk?.(hit.projectId);
        return;
      default: {
        const sel = this.scene.selection;
        if (sel.seatId) cb.onSelectSeat?.(null);
        if (sel.objectId) cb.onSelectObject?.(null);
      }
    }
  }

  private handleDragStart(hit: CampusHitResult, sx: number, sy: number): boolean {
    const layers = this.layers;
    if (!layers) return false;
    if (this.build.enabled) {
      if (hit.kind !== "object") return false;
      const obj = this.index.objectsById.get(hit.objectId);
      if (!obj) return false;
      this.objectDragId = obj.id;
      this.localDraft = { assetId: obj.assetId, stationKind: obj.kind, rot: obj.rot, movingObjectId: obj.id };
      layers.furniture.setMovingObject(obj.id);
      this.callbacks.onBuildPickUp?.(obj.id);
      this.updateBuildPreview(sx, sy);
      return true;
    }
    if (hit.kind !== "seat") return false;
    if (!layers.characters.beginSeatDrag(hit.seatId, this.dragWorldPoint({ x: sx, y: sy }))) return false;
    this.beginCharacterDrag({ kind: "campus", seatId: hit.seatId });
    return true;
  }

  private handleDragMove(sx: number, sy: number, vx: number): void {
    if (this.objectDragId) {
      this.updateBuildPreview(sx, sy);
      return;
    }
    this.layers?.characters.moveDrag(this.dragWorldPoint({ x: sx, y: sy }), vx);
  }

  private handleDragEnd(sx: number, sy: number, cancelled: boolean): void {
    if (this.objectDragId) {
      this.objectDragId = null;
      const preview = this.buildPreview;
      if (!cancelled && preview?.valid) this.callbacks.onBuildPlace?.(preview);
      else this.callbacks.onBuildCancel?.();
      this.localDraft = null;
      this.layers?.furniture.setMovingObject(this.build.draft?.movingObjectId ?? null);
      this.refreshBuildPreview();
      return;
    }
    const source = this.dragSource;
    const target = cancelled ? ({ kind: "none" } as const) : this.dropTargetAt(sx, sy);
    this.layers?.characters.endDrag();
    this.endCharacterDrag();
    if (source) this.finishDrop(source, target);
  }

  private attachHotkeys(): () => void {
    const onKey = (event: KeyboardEvent): void => {
      if (!isCanvasHotkeyAllowed(event)) return;
      if (event.key === "Escape") {
        if (this.externalDragCleanup) this.cancelExternalDrag();
        else if (this.layers?.characters.isDragging || this.objectDragId) this.input?.cancel();
        else if (this.build.enabled && this.activeDraft()) {
          this.localDraft = null;
          this.callbacks.onBuildCancel?.();
        }
        return;
      }
      if ((event.key === "r" || event.key === "R") && this.build.enabled && !event.ctrlKey && !event.metaKey && !event.altKey) {
        if (this.localDraft) {
          this.localDraft = { ...this.localDraft, rot: (this.localDraft.rot + 1) % 4 };
          this.refreshBuildPreview();
        } else {
          this.callbacks.onBuildRotate?.();
        }
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }

  // ── drag & drop ───────────────────────────────────────────────────────────

  private beginCharacterDrag(source: CharacterDragSource): void {
    this.dragSource = source;
    const seat =
      source.kind === "campus"
        ? this.index.seatsById.get(source.seatId) ?? null
        : source.payload.seatId
          ? this.index.seatsById.get(source.payload.seatId) ?? null
          : null;
    this.dragCompat = this.computeCompatibility(seat);
    this.layers?.furniture.setDragCompatibility(this.dragCompat);
  }

  private endCharacterDrag(): void {
    this.dragSource = null;
    this.dragCompat = null;
    this.layers?.furniture.setDragCompatibility(null);
  }

  private computeCompatibility(seat: Parameters<typeof isStationCompatible>[3]): Map<ObjectId, boolean> {
    const pack = this.pack;
    const map = new Map<ObjectId, boolean>();
    if (!pack) return map;
    for (const obj of this.index.objects) {
      const item = resolveItemSpec(pack.furniture, obj.kind, obj.assetId);
      if (!item?.layers.seat) continue;
      map.set(obj.id, isStationCompatible(this.index, pack.furniture, obj.id, seat));
    }
    return map;
  }

  private dropTargetAt(sx: number, sy: number): CampusDropTarget {
    const layers = this.layers;
    if (!layers) return { kind: "none" };
    const world = this.camera.screenToWorld(sx, sy);
    const hit = layers.furniture.hitTestObject(world.x, world.y);
    if (hit?.kind === "object" && this.dragCompat?.has(hit.objectId)) {
      return { kind: "station", objectId: hit.objectId, compatible: this.dragCompat.get(hit.objectId) ?? false };
    }
    const tile = worldToTile(world.x, world.y, this.proj);
    return this.index.walkable.has(cellKey(tile.gx, tile.gz)) ? { kind: "floor", gx: tile.gx, gz: tile.gz } : { kind: "none" };
  }

  private finishDrop(source: CharacterDragSource, target: CampusDropTarget): void {
    const layers = this.layers;
    const seatId = source.kind === "campus" ? source.seatId : source.payload.seatId;
    if (layers && seatId) {
      if (target.kind === "station" && target.compatible) {
        const placement = layers.furniture.getSeatAnchor(target.objectId);
        if (placement) layers.characters.setPendingHome(seatId, { point: placement.point, placement, objectId: target.objectId }, "station");
      } else if (target.kind === "floor") {
        layers.characters.setPendingHome(seatId, { point: { gx: target.gx + 0.5, gz: target.gz + 0.5 }, placement: null, objectId: null }, "floor");
      }
    }
    this.callbacks.onCharacterDrop?.({ source, target });
  }

  private dragWorldPoint(local: Vec2): Vec2 {
    return this.camera.screenToWorld(local.x, local.y + DRAG_HANG_OFFSET_PX);
  }

  private clientToLocal(clientX: number, clientY: number): Vec2 {
    const rect = this.app?.canvas.getBoundingClientRect();
    return rect ? { x: clientX - rect.left, y: clientY - rect.top } : { x: clientX, y: clientY };
  }

  private isInsideCanvas(clientX: number, clientY: number): boolean {
    const rect = this.app?.canvas.getBoundingClientRect();
    return !!rect && clientX >= rect.left && clientX <= rect.right && clientY >= rect.top && clientY <= rect.bottom;
  }

  // ── build mode ────────────────────────────────────────────────────────────

  private activeDraft(): BuildPlacementDraft | null {
    if (!this.build.enabled) return null;
    return this.localDraft ?? this.build.draft;
  }

  private refreshBuildPreview(): void {
    if (this.lastPointer && this.activeDraft()) this.updateBuildPreview(this.lastPointer.x, this.lastPointer.y);
    else this.setBuildPreview(null);
  }

  private updateBuildPreview(sx: number, sy: number): void {
    const draft = this.activeDraft();
    const pack = this.pack;
    const layers = this.layers;
    if (!draft || !pack || !layers) {
      this.setBuildPreview(null);
      return;
    }
    const world = this.camera.screenToWorld(sx, sy);
    const tile = worldToTile(world.x, world.y, this.proj);
    const item = resolveItemSpec(pack.furniture, draft.stationKind, draft.assetId);
    const cells = item ? itemCells(item, tile.gx, tile.gz, draft.rot) : [tile];
    const occupancy = buildOccupancy(this.index.objects, pack.furniture, draft.movingObjectId);
    for (const table of this.podTables) occupancy.set(cellKey(table.tile.gx, table.tile.gz), `pod-table:${table.projectId}`);
    const { valid, blockedReason } = validatePlacement(cells, occupancy, this.index.walkable);
    const pod = this.podLayouts.find((p) => boundsContainTile(p.rug, tile.gx + 0.5, tile.gz + 0.5)) ?? null;
    const preview: BuildPlacementPreview = {
      assetId: item?.id ?? draft.assetId,
      stationKind: draft.stationKind,
      gx: tile.gx,
      gz: tile.gz,
      rot: draft.rot,
      cells,
      valid,
      blockedReason,
      snappedProjectId: pod?.projectId ?? null,
      movingObjectId: draft.movingObjectId,
    };
    let snap: GhostPodSnap | null = null;
    if (pod) {
      let nearestDesk: GhostPodSnap["nearestDesk"] = null;
      let best = Infinity;
      for (const id of pod.deskChain) {
        if (id === draft.movingObjectId) continue;
        const c = layers.furniture.getObjectCenter(id);
        if (!c) continue;
        const d = Math.hypot(c.gx - (tile.gx + 0.5), c.gz - (tile.gz + 0.5));
        if (d < best) {
          best = d;
          nearestDesk = c;
        }
      }
      snap = { rug: pod.rug, accentColor: pod.accentColor, nearestDesk };
    }
    layers.ghost.show(preview, item, snap);
    this.setBuildPreview(preview);
  }

  private setBuildPreview(preview: BuildPlacementPreview | null): void {
    if (!preview) this.layers?.ghost.hide();
    const before = JSON.stringify(this.buildPreview);
    this.buildPreview = preview;
    if (JSON.stringify(preview) !== before) this.callbacks.onBuildPreviewChange?.(preview);
  }

  // ── renderer status & context loss ───────────────────────────────────────

  private setStatus(status: RendererStatus): void {
    if (status === this.status) return;
    this.status = status;
    this.callbacks.onRendererStatusChange?.(status);
  }

  private attachContextHandlers(canvas: HTMLCanvasElement): () => void {
    const onLost = (event: Event): void => {
      event.preventDefault();
      this.contextGen += 1;
      this.contextLost = true;
      this.input?.cancel();
      this.cancelExternalDrag();
      this.app?.ticker.stop();
      this.setStatus("context_lost");
    };
    const onRestored = (): void => {
      void this.restoreAfterContextLoss(this.contextGen);
    };
    canvas.addEventListener("webglcontextlost", onLost);
    canvas.addEventListener("webglcontextrestored", onRestored);
    return () => {
      canvas.removeEventListener("webglcontextlost", onLost);
      canvas.removeEventListener("webglcontextrestored", onRestored);
    };
  }

  /**
   * Rebuild after `webglcontextrestored` for loss generation `gen`. If the context is lost again (or
   * the engine destroyed) while textures reload, this stale restore neither publishes sources nor
   * restarts the ticker — the newer restore owns recovery.
   */
  private async restoreAfterContextLoss(gen: number): Promise<void> {
    if (this.destroyed || gen !== this.contextGen) return;
    const isCurrent = (): boolean => !this.destroyed && gen === this.contextGen;
    this.setStatus("restoring");
    try {
      await this.loader.reloadAllAfterContextRestore(isCurrent);
    } catch (error) {
      if (isLoaderDestroyedError(error) || !isCurrent()) return;
      console.warn("[campus] texture restore failed; continuing with available sources", error);
    }
    if (!isCurrent()) return;
    this.contextLost = false;
    const layers = this.layers;
    if (!layers) return; // Still loading: `mount()` finishes and starts the ticker itself.
    layers.tileMap.rebuildGraphics();
    layers.furniture.rebuildGraphics();
    layers.characters.rebuildGraphics();
    layers.lighting.rebuildGraphics();
    this.applyScene();
    this.app?.ticker.start();
    this.setStatus("ready");
  }
}
