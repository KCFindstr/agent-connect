/**
 * `CampusEngine`: owns the PixiJS v8 `Application` and orchestrates every campus subsystem.
 * React never sees a Pixi object: it talks to the engine through this imperative API, typed
 * callbacks and the React-free `OverlayChannel`.
 */
// Must load before `Application.init`: installs Pixi's CSP-compatible (no `new Function` / `eval`)
// shader & uniform-sync implementations so the packaged Tauri `script-src 'self'` CSP can run it (P0-01).
import "pixi.js/unsafe-eval";

import type { ObjectId, ProjectId, SeatId } from "@acr/shared-types";
import { Application, Container, type Ticker } from "pixi.js";

import { isCanvasHotkeyAllowed } from "../hooks";
import { AssetPackLoader, isLoaderDestroyedError, type LoadedAssetPack } from "./AssetPackLoader";
import { BuildGhost, type GhostPodSnap } from "./BuildGhost";
import { CameraController } from "./CameraController";
import { CharacterLayer } from "./CharacterLayer";
import { DEFAULT_CONTACT_SHADOW } from "./constants";
import { FurnitureLayer, type PodTablePlacement } from "./FurnitureLayer";
import {
  buildOccupancy,
  draftRugFootprint,
  placementCells,
  resolveItemSpec,
  rugBounds,
  seatPlacementFor,
  validatePlacement,
} from "./furnitureGeometry";
import { DEFAULT_HOVER_TIP_DELAY_MS, HoverCardController, clampHoverTipDelayMs } from "./hoverTiming";
import { InputRouter } from "./InputRouter";
import {
  DEFAULT_ISO,
  boundsContainTile,
  cellKey,
  computeOffscreenEdgeArrow,
  createIsoProjection,
  gridToWorld,
  isPointInViewport,
  nextRot,
  normalizeRot,
  worldToGrid,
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
  type FurnitureManifest,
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
  hoverTipDelayMs?: number;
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
const HIDDEN_ANCHOR: Readonly<OverlayAnchor> = Object.freeze({ x: 0, y: 0, visible: false, angleRad: 0, maxWidth: 0, tailOffsetX: 0 });
/**
 * A released Project Carpet hover lingers this long (ms), so the pointer can cross from the carpet onto
 * its floating DOM tag (which fires the canvas `pointerleave` first) without dismissing the tag.
 */
const POD_HOVER_GRACE_MS = 320;
/** Short hover grace (ms) while crossing between a Pixi character rig and its expanded DOM stats card. */
const SEAT_HOVER_GRACE_MS = 250;
/** Max CSS width and viewport gutter for expanded character hover cards. */
const NAMEPLATE_CARD_MAX_W = 264;
const NAMEPLATE_GUTTER_PX = 8;
/** Gap between a Project Carpet's front corner and its floating tag (CSS px). */
const PROJECT_TAG_GAP_PX = 6;
/** Edge gutter kept between floating project tags and visible canvas / HUD bounds (CSS px). */
const PROJECT_TAG_GUTTER_PX = 8;
/** Corridor padding keeping carpet hover alive while crossing open floor toward an apron tag. */
const PROJECT_TAG_CORRIDOR_PAD_PX = 14;
/** Safe max half-width (`max-w-[14rem]` = 224px) and horizontal gutter for speech bubbles on narrow viewports. */
const BUBBLE_MAX_HALF_W = 114;
const BUBBLE_EDGE_GUTTER_PX = 8;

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
  /** True once a WebGL context loss occurred until a post-layers restore completes (P1 #6). */
  private needsContextRestore = false;
  /** Reused per-frame overlay anchors (zero per-tick Map / object allocation, P2-01). */
  private readonly overlayFrame = new Map<string, OverlayAnchor>();
  private readonly overlayStamp = new Map<string, number>();
  private frameStamp = 0;
  private readonly minimapListeners = new Set<() => void>();
  private minimapDirty = true;
  private minimapTimer = 0;
  private dragCompat: Map<ObjectId, boolean> | null = null;
  private externalDragCleanup: (() => void) | null = null;
  /** Project Carpet hover sources: the canvas (`pod_rug` hit) and the floating DOM tag. */
  private rugHoverPodId: ProjectId | null = null;
  private tagHoverPodId: ProjectId | null = null;
  private hoveredPodId: ProjectId | null = null;
  private readonly podHover = new HoverCardController<ProjectId>();
  /** Character hover/focus sources: Pixi character rig, DOM nameplate pointer hover, and keyboard focus. */
  private rigHoverSeatId: SeatId | null = null;
  private plateHoverSeatId: SeatId | null = null;
  private focusSeatId: SeatId | null = null;
  private hoveredSeatId: SeatId | null = null;
  private readonly seatHover = new HoverCardController<SeatId>();
  private hoverTipDelayMs: number;
  private hoveredPlateSize: { width: number; height: number } = { width: NAMEPLATE_CARD_MAX_W, height: 152 };
  private hoveredPlateMeasuredFor: SeatId | null = null;
  private hoveredTagCandidateIdx: number | null = null;
  /** Screen-space box (canvas-local CSS px) of the currently visible project tag, for hover corridor tracking. */
  private activeProjectTagRect: { x0: number; y0: number; x1: number; y1: number } | null = null;
  /** Cached HUD/overlay obstacle rects & modal scrim state to avoid per-frame DOM reads on stationary frames. */
  private hudObstacleCache: {
    rects: Array<{ x0: number; y0: number; x1: number; y1: number }>;
    hasModalScrim: boolean;
    atMs: number;
  } | null = null;
  /** Measured CSS size of the rendered `OverlayProjectTag` dossier card for accurate 2D occlusion checks (P2 #5). */
  private projectTagSize: { width: number; height: number } = { width: 276, height: 136 };
  /** Exact `(projectId, width)` for which `projectTagSize.height` was measured (prevents stale-width paints). */
  private projectTagMeasuredFor: { projectId: ProjectId; width: number } | null = null;
  /** Last canvas-local pointer position while directly over the hovered Project Carpet (corridor origin). */
  private lastRugHoverScreen: Vec2 | null = null;

  constructor(options: CampusEngineOptions = {}) {
    this.callbacks = options.callbacks ?? {};
    this.mood = options.lightingMood ?? "morning";
    this.reduceMotion = options.reduceMotion ?? false;
    this.hoverTipDelayMs = clampHoverTipDelayMs(options.hoverTipDelayMs ?? DEFAULT_HOVER_TIP_DELAY_MS);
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
      const onWindowBlur = (): void => this.clearHoverState();
      window.addEventListener("blur", onWindowBlur);
      this.cleanups.push(
        this.camera.attachKeyboard(window),
        this.attachHotkeys(),
        () => window.removeEventListener("blur", onWindowBlur),
      );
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
      } else if (this.needsContextRestore) {
        // Context lost & restored while assets were still loading: complete recovery now that layers exist.
        void this.restoreAfterContextLoss(this.contextGen);
      } else {
        this.enterReadyState();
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
    const prev = this.scene;
    this.scene = state;
    const sameSelection =
      state.selection.seatId === prev.selection.seatId &&
      state.selection.objectId === prev.selection.objectId &&
      state.selection.subagent?.parentSeatId === prev.selection.subagent?.parentSeatId &&
      state.selection.subagent?.childId === prev.selection.subagent?.childId;
    if (this.layers && state.snapshot === prev.snapshot && sameSelection) {
      // Ledger or activity-hint-only updates never change tiles, furniture, or rigs.
      this.refreshOverlayItems();
      return;
    }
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

  /** Configure mouse hover delay (ms, clamped 0..1000) before Character & Project Carpet stats cards open. */
  setHoverTipDelayMs(ms: number): void {
    const next = clampHoverTipDelayMs(ms);
    if (next === this.hoverTipDelayMs) return;
    this.hoverTipDelayMs = next;
    const nowMs = CampusEngine.monotonicNowMs();
    const seatAfter = this.seatHover.updateDelay(next, this.plateHoverSeatId ?? this.rigHoverSeatId, nowMs);
    if (seatAfter !== this.hoveredSeatId) this.applyHoveredSeat(seatAfter);
    const podAfter = this.podHover.updateDelay(next, this.tagHoverPodId ?? this.rugHoverPodId, nowMs);
    if (podAfter !== this.hoveredPodId) this.applyHoveredPod(podAfter);
  }

  private isHoverBlocked(): boolean {
    return this.build.enabled || this.dragSource !== null || this.objectDragId !== null || this.dragCompat !== null;
  }

  setBuildMode(state: BuildModeState): void {
    this.build = state;
    if (!state.enabled) this.localDraft = null;
    else this.clearHoverState();
    this.layers?.tileMap.setBuildMode(state.enabled);
    this.layers?.furniture.setMovingObject(this.activeDraft()?.movingObjectId ?? null);
    this.refreshBuildPreview();
  }

  /** Clear all canvas & floating-tag hover state (used on camera moves, modal open, drag start, pointerdown, blur). */
  clearHoverState(): void {
    const hadHover =
      this.hoverSignature !== "" ||
      this.hoveredPodId !== null ||
      this.rugHoverPodId !== null ||
      this.tagHoverPodId !== null ||
      this.podHover.hasWork ||
      this.hoveredSeatId !== null ||
      this.rigHoverSeatId !== null ||
      this.plateHoverSeatId !== null ||
      this.focusSeatId !== null ||
      this.seatHover.hasWork;
    this.hoverSignature = "";
    this.layers?.furniture.setHover(null);
    this.clearPodHover();
    this.clearSeatHover();
    const canvas = this.app?.canvas;
    if (canvas && !(this.build.enabled && this.activeDraft())) canvas.style.cursor = "grab";
    if (hadHover) this.callbacks.onHoverChange?.(null);
  }

  /**
   * Resolve a click on the floating Project Carpet tag through the exact same foreground hit test as
   * the canvas so the tag can never steal a click intended for an overlapping character or station.
   */
  activateProjectTag(projectId: ProjectId, clientX: number, clientY: number): void {
    const layers = this.layers;
    if (!layers || this.build.enabled) return;
    if (Number.isFinite(clientX) && Number.isFinite(clientY) && (clientX !== 0 || clientY !== 0)) {
      const local = this.clientToLocal(clientX, clientY);
      const world = this.camera.screenToWorld(local.x, local.y);
      const foreground = layers.characters.hitTest(world.x, world.y) ?? layers.furniture.hitTestObject(world.x, world.y);
      if (foreground) {
        this.handleClick(foreground, local.x, local.y);
        return;
      }
    }
    this.clearHoverState();
    this.callbacks.onOpenProjectShowcase?.(projectId);
  }

  /** Update measured DOM dimensions of the floating Project Carpet card (ignoring stale reports from prior pods). */
  setProjectTagSize(projectId: ProjectId, width: number, height: number): void {
    if (projectId !== this.hoveredPodId || !(width > 0 && height > 0)) return;
    const roundedW = Math.round(width);
    const sizeChanged =
      Math.abs(width - this.projectTagSize.width) >= 0.5 || Math.abs(height - this.projectTagSize.height) >= 0.5;
    const targetChanged =
      this.projectTagMeasuredFor?.projectId !== projectId || this.projectTagMeasuredFor.width !== roundedW;
    this.projectTagSize = { width, height };
    this.projectTagMeasuredFor = { projectId, width: roundedW };
    if ((sizeChanged || targetChanged) && this.status === "ready") {
      this.pushOverlayFrame();
    }
  }

  /** The floating Project Carpet tag reports pointer enter / leave so crossing onto it keeps it open. */
  setProjectTagHover(projectId: ProjectId | null): void {
    this.tagHoverPodId = this.isHoverBlocked() ? null : projectId;
    this.syncPodHover();
  }

  /** Character nameplate reports mouse pointer enter / leave independently of keyboard focus. */
  setNameplateHover(seatId: SeatId | null): void {
    this.plateHoverSeatId = this.isHoverBlocked() ? null : seatId;
    if (this.plateHoverSeatId !== null) this.clearPodHover();
    this.syncSeatHover();
  }

  /** Character nameplate reports keyboard focus / blur independently of mouse pointer hover. */
  setNameplateFocus(seatId: SeatId | null): void {
    this.focusSeatId = this.isHoverBlocked() ? null : seatId;
    if (this.focusSeatId !== null) this.clearPodHover();
    this.syncSeatHover();
  }

  /** Track the rendered CSS dimensions of the expanded character stats card for clean viewport clamping. */
  setHoveredNameplateSize(seatId: SeatId, width: number, height: number): void {
    if (seatId !== this.hoveredSeatId || !(width > 0 && height > 0)) return;
    const changed =
      this.hoveredPlateMeasuredFor !== seatId ||
      Math.abs(width - this.hoveredPlateSize.width) >= 0.5 ||
      Math.abs(height - this.hoveredPlateSize.height) >= 0.5;
    this.hoveredPlateSize = { width, height };
    this.hoveredPlateMeasuredFor = seatId;
    if (changed && this.status === "ready") this.pushOverlayFrame();
  }

  /** Width of a right-side drawer covering the canvas (auto-pan + edge-arrow clamp). */
  setRightInset(px: number): void {
    const next = Math.max(0, px);
    if (next !== this.rightInsetPx) {
      this.rightInsetPx = next;
      this.hudObstacleCache = null;
    }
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
    this.clearHoverState();
    this.camera.focusWorldPoint(anchor.feet.x, (anchor.feet.y + anchor.headTop.y) / 2, rightInsetPx);
    return true;
  }

  focusWorldPoint(wx: number, wy: number, rightInsetPx: number = this.rightInsetPx): void {
    this.clearHoverState();
    this.camera.focusWorldPoint(wx, wy, rightInsetPx);
  }

  zoomBy(steps: number): void {
    this.clearHoverState();
    this.camera.zoomBy(steps);
  }

  resetCamera(): void {
    this.clearHoverState();
    this.camera.resetView(this.reduceMotion);
  }

  saveBookmark(id: string, label: string | null = null): CameraBookmark {
    return this.camera.saveBookmark(id, label);
  }

  goToBookmark(id: string): boolean {
    this.clearHoverState();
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

  /** Canvas-local CSS px hit test (topmost character → furniture → Project Carpet → floor tile). */
  hitTestScreen(sx: number, sy: number): CampusHitResult | null {
    const layers = this.layers;
    if (!layers) return null;
    const world = this.camera.screenToWorld(sx, sy);
    const hit = layers.characters.hitTest(world.x, world.y) ?? layers.furniture.hitTestObject(world.x, world.y);
    if (hit) return hit;
    const podRug = layers.tileMap.hitTestPodRug(world.x, world.y);
    if (podRug) return { kind: "pod_rug", projectId: podRug };
    const tile = worldToTile(world.x, world.y, this.proj);
    return this.index.walkable.has(cellKey(tile.gx, tile.gz)) ? { kind: "tile", gx: tile.gx, gz: tile.gz } : null;
  }

  /** Begin a pointer-driven drag of a CrossPet from the bottom dock (window-level tracking). */
  startExternalDrag(payload: ExternalDragPayload, clientX: number, clientY: number): void {
    const layers = this.layers;
    if (!layers || this.status !== "ready") return;
    this.clearHoverState();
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
    this.clearHoverState();
    if (!this.dragCompat) {
      this.dragCompat = this.computeCompatibility(null);
      this.layers?.furniture.setDragCompatibility(this.dragCompat);
    }
    const local = this.clientToLocal(clientX, clientY);
    return this.dropTargetAt(local.x, local.y);
  }

  /** HTML5 drop: resolve the target and report it. */
  dropExternalPayload(payload: ExternalDragPayload, clientX: number, clientY: number): void {
    this.clearHoverState();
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
    const ghost = new BuildGhost({ loader: this.loader, furniture, proj, artScale, palette });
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
    this.index = indexScene(this.scene.snapshot, furniture);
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
    if (this.hoveredPodId !== null && !this.podLayouts.some((pod) => pod.projectId === this.hoveredPodId)) this.clearPodHover();
    if (this.hoveredSeatId !== null && !this.index.seatsById.has(this.hoveredSeatId)) this.clearSeatHover();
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
    this.overlay.setItems(
      buildOverlayItems(this.index, this.scene, this.layers?.fx.mentionTarget ?? null, this.hoveredPodId, this.hoveredSeatId),
    );
  }

  // ── Character nameplate hover ─────────────────────────────────────────────

  private static monotonicNowMs(): number {
    return typeof performance !== "undefined" ? performance.now() : Date.now();
  }

  /** Minimum vertical height required before expanding a character stats card. */
  private minSeatCardHeight(): number {
    return Math.max(130, Math.ceil(this.hoveredPlateSize.height));
  }

  /** Open after `hoverTipDelayMs` on mouse hover (0ms on keyboard focus); release after monotonic `SEAT_HOVER_GRACE_MS`. */
  private syncSeatHover(): void {
    const hoverTarget = this.plateHoverSeatId ?? this.rigHoverSeatId;
    const focusTarget = this.focusSeatId;
    if ((hoverTarget !== null || focusTarget !== null) && this.availableSeatCardHeight() < this.minSeatCardHeight()) {
      this.applyHoveredSeat(this.seatHover.clear());
      return;
    }
    const next = this.seatHover.sync(
      hoverTarget,
      focusTarget,
      this.hoverTipDelayMs,
      SEAT_HOVER_GRACE_MS,
      CampusEngine.monotonicNowMs(),
    );
    this.applyHoveredSeat(next);
  }

  private availableSeatCardHeight(): number {
    const cam = this.camera.transform;
    const { rects: obstacles, hasModalScrim } = this.readHudObstacles();
    if (hasModalScrim) return 0;
    let topSafe = 56;
    let bottomSafe = cam.viewportHeight - 88;
    for (const box of obstacles) {
      if (box.y1 >= cam.viewportHeight - 24 && box.y0 > 24) {
        bottomSafe = Math.min(bottomSafe, Math.floor(box.y0 - 4));
      } else if (box.y0 <= 24 && box.y1 < cam.viewportHeight * 0.45) {
        topSafe = Math.max(topSafe, Math.ceil(box.y1 + 4));
      }
    }
    return Math.max(0, Math.min(cam.viewportHeight - NAMEPLATE_GUTTER_PX, bottomSafe) - topSafe);
  }

  private tickSeatHover(): void {
    if (
      (this.hoveredSeatId !== null || this.seatHover.pendingId !== null) &&
      (this.readHudObstacles().hasModalScrim || this.availableSeatCardHeight() < this.minSeatCardHeight())
    ) {
      this.clearSeatHover();
      return;
    }
    if (!this.seatHover.hasWork) return;
    const next = this.seatHover.tick(
      this.plateHoverSeatId ?? this.rigHoverSeatId,
      this.focusSeatId,
      CampusEngine.monotonicNowMs(),
    );
    this.applyHoveredSeat(next);
  }

  private clearSeatHover(): void {
    this.rigHoverSeatId = null;
    this.plateHoverSeatId = null;
    this.focusSeatId = null;
    this.applyHoveredSeat(this.seatHover.clear());
  }

  private applyHoveredSeat(seatId: SeatId | null): void {
    if (seatId === this.hoveredSeatId) return;
    this.hoveredSeatId = seatId;
    this.hoveredPlateMeasuredFor = null;
    if (seatId !== null) this.clearPodHover();
    this.refreshOverlayItems();
  }

  // ── Project Carpet hover ──────────────────────────────────────────────────

  /** Open after `hoverTipDelayMs` on carpet hover; release only lands after `POD_HOVER_GRACE_MS` (see `tickPodHover`). */
  private syncPodHover(): void {
    const hoverTarget = this.tagHoverPodId ?? this.rugHoverPodId;
    const next = this.podHover.sync(
      hoverTarget,
      null,
      this.hoverTipDelayMs,
      POD_HOVER_GRACE_MS,
      CampusEngine.monotonicNowMs(),
    );
    this.applyHoveredPod(next);
  }

  private tickPodHover(): void {
    if (!this.podHover.hasWork) return;
    const next = this.podHover.tick(
      this.tagHoverPodId ?? this.rugHoverPodId,
      null,
      CampusEngine.monotonicNowMs(),
    );
    this.applyHoveredPod(next);
  }

  private clearPodHover(): void {
    this.rugHoverPodId = null;
    this.tagHoverPodId = null;
    this.applyHoveredPod(this.podHover.clear());
  }

  private applyHoveredPod(projectId: ProjectId | null): void {
    if (projectId === this.hoveredPodId) return;
    this.hoveredPodId = projectId;
    this.hoveredTagCandidateIdx = null;
    this.activeProjectTagRect = null;
    this.projectTagMeasuredFor = null;
    if (projectId === null) this.lastRugHoverScreen = null;
    this.hudObstacleCache = null;
    this.layers?.tileMap.setHoveredPod(projectId);
    this.refreshOverlayItems();
  }

  /** Revalidate hover release when a tag moves or disappears so carpet hover can never stick indefinitely. */
  private revalidatePodCorridor(): void {
    if (this.hoveredPodId === null || this.rugHoverPodId !== null || this.tagHoverPodId !== null) return;
    const p = this.lastPointer;
    const inside = p !== null && this.isPointerInTagCorridor(p.x, p.y, this.hoveredPodId);
    if (!inside) {
      this.podHover.armRelease(POD_HOVER_GRACE_MS, CampusEngine.monotonicNowMs());
    }
  }

  /** Canvas-local rects of visible HUD chrome, menus, dialogs, and drawers, cached briefly to avoid 60Hz DOM reads. */
  private readHudObstacles(): { rects: Array<{ x0: number; y0: number; x1: number; y1: number }>; hasModalScrim: boolean } {
    const now = typeof performance !== "undefined" ? performance.now() : Date.now();
    if (this.hudObstacleCache && now - this.hudObstacleCache.atMs < 120) {
      return this.hudObstacleCache;
    }
    const host = this.host;
    if (!host || typeof document === "undefined") {
      return { rects: [], hasModalScrim: false };
    }
    const hasModalScrim = document.querySelector('.pcr-scrim[data-state="open"]') !== null;
    const hostRect = host.getBoundingClientRect();
    const rects: Array<{ x0: number; y0: number; x1: number; y1: number }> = [];
    const nodes = document.querySelectorAll<HTMLElement>(
      '[data-campus-hud-obstacle="true"], [role="dialog"], [role="complementary"], [role="menu"], .pcr-menu',
    );
    for (const node of nodes) {
      const r = node.getBoundingClientRect();
      if (r.width <= 0 || r.height <= 0) continue;
      rects.push({
        x0: r.left - hostRect.left - 4,
        y0: r.top - hostRect.top - 4,
        x1: r.right - hostRect.left + 4,
        y1: r.bottom - hostRect.top + 4,
      });
    }
    this.hudObstacleCache = { rects, hasModalScrim, atMs: now };
    return this.hudObstacleCache;
  }

  /** Distance squared from point `p` to segment `[a, b]`. */
  private static pointToSegmentDistSq(px: number, py: number, ax: number, ay: number, bx: number, by: number): number {
    const dx = bx - ax;
    const dy = by - ay;
    const lenSq = dx * dx + dy * dy;
    const t = lenSq > 0 ? Math.max(0, Math.min(1, ((px - ax) * dx + (py - ay) * dy) / lenSq)) : 0;
    const projX = ax + t * dx;
    const projY = ay + t * dy;
    return (px - projX) * (px - projX) + (py - projY) * (py - projY);
  }

  /** True when `(px, py)` lies inside non-degenerate triangle `(ax, ay)-(bx, by)-(cx, cy)`. */
  private static pointInTriangle(px: number, py: number, ax: number, ay: number, bx: number, by: number, cx: number, cy: number): boolean {
    const twiceArea = (bx - ax) * (cy - ay) - (cx - ax) * (by - ay);
    if (Math.abs(twiceArea) < 1e-6) return false;
    const d1 = (px - bx) * (ay - by) - (ax - bx) * (py - by);
    const d2 = (px - cx) * (by - cy) - (bx - cx) * (py - cy);
    const d3 = (px - ax) * (cy - ay) - (cx - ax) * (py - ay);
    const hasNeg = d1 < 0 || d2 < 0 || d3 < 0;
    const hasPos = d1 > 0 || d2 > 0 || d3 > 0;
    return !(hasNeg && hasPos);
  }

  /** Tight funnel from the pointer's rug-exit point to all exposed facing edges of the card (bounded padding, no collinear leak). */
  private isPointerInTagCorridor(sx: number, sy: number, projectId: ProjectId): boolean {
    const tagRect = this.activeProjectTagRect;
    const rug = this.podLayouts.find((pod) => pod.projectId === projectId)?.rug;
    if (!tagRect || !rug) return false;
    // Pointer inside the card (with tiny 4px border tolerance) keeps hover alive.
    if (sx >= tagRect.x0 - 4 && sx <= tagRect.x1 + 4 && sy >= tagRect.y0 - 4 && sy <= tagRect.y1 + 4) return true;
    let origin = this.lastRugHoverScreen;
    if (!origin) {
      const tagCx = (tagRect.x0 + tagRect.x1) / 2;
      const tagCy = (tagRect.y0 + tagRect.y1) / 2;
      const tagWorld = this.camera.screenToWorld(tagCx, tagCy);
      const tagGrid = worldToGrid(tagWorld.x, tagWorld.y, this.proj);
      const nearGx = Math.max(rug.minGx, Math.min(rug.maxGx, tagGrid.gx));
      const nearGz = Math.max(rug.minGz, Math.min(rug.maxGz, tagGrid.gz));
      const nearWorld = gridToWorld(nearGx, nearGz, 0, this.proj);
      origin = worldToScreen(nearWorld.x, nearWorld.y, this.camera.transform);
    }
    // Collect every card edge exposed toward the rug-exit origin (one edge orthogonally, two diagonally).
    const edges: Array<readonly [number, number, number, number]> = [];
    if (origin.y < tagRect.y0) edges.push([tagRect.x0, tagRect.y0, tagRect.x1, tagRect.y0]);
    else if (origin.y > tagRect.y1) edges.push([tagRect.x0, tagRect.y1, tagRect.x1, tagRect.y1]);
    if (origin.x < tagRect.x0) edges.push([tagRect.x0, tagRect.y0, tagRect.x0, tagRect.y1]);
    else if (origin.x > tagRect.x1) edges.push([tagRect.x1, tagRect.y0, tagRect.x1, tagRect.y1]);
    if (edges.length === 0) return false;
    const padSq = PROJECT_TAG_CORRIDOR_PAD_PX * PROJECT_TAG_CORRIDOR_PAD_PX;
    for (const [ax, ay, bx, by] of edges) {
      if (
        CampusEngine.pointInTriangle(sx, sy, origin.x, origin.y, ax, ay, bx, by) ||
        CampusEngine.pointToSegmentDistSq(sx, sy, origin.x, origin.y, ax, ay) <= padSq ||
        CampusEngine.pointToSegmentDistSq(sx, sy, origin.x, origin.y, bx, by) <= padSq ||
        CampusEngine.pointToSegmentDistSq(sx, sy, ax, ay, bx, by) <= padSq
      ) {
        return true;
      }
    }
    return false;
  }

  /** Candidate anchors for a Project Carpet card; matches layout & collision width identically and waits for exact measured height. */
  private placeProjectTag(key: string, projectId: ProjectId, viewport: { width: number; height: number }): void {
    const layers = this.layers;
    const rug = this.podLayouts.find((pod) => pod.projectId === projectId)?.rug;
    const hideTag = (layoutMaxW: number = 0): void => {
      this.hoveredTagCandidateIdx = null;
      this.activeProjectTagRect = null;
      this.writeAnchor(key, HIDDEN_ANCHOR.x, HIDDEN_ANCHOR.y, false, 0, layoutMaxW, 0);
      this.revalidatePodCorridor();
    };
    if (!layers || !rug) {
      hideTag();
      return;
    }
    const visibleWidth = Math.max(0, viewport.width - this.rightInsetPx);
    const usableWidth = Math.max(0, visibleWidth - PROJECT_TAG_GUTTER_PX * 2);
    const maxTagW = Math.round(Math.min(276, usableWidth));
    const { rects: obstacles, hasModalScrim } = this.readHudObstacles();
    if (hasModalScrim) {
      hideTag(maxTagW > 0 ? maxTagW : 0);
      return;
    }
    if (usableWidth < 180 || maxTagW <= 0) {
      hideTag(maxTagW > 0 ? maxTagW : 0);
      return;
    }
    // Wait until ResizeObserver reports the real height at this exact width so a widen/narrow never paints over obstacles.
    const measuredAtWidth =
      this.projectTagMeasuredFor !== null &&
      this.projectTagMeasuredFor.projectId === projectId &&
      this.projectTagMeasuredFor.width === maxTagW;
    if (!measuredAtWidth) {
      hideTag(maxTagW);
      return;
    }
    const tagW = maxTagW;
    const tagH = this.projectTagSize.height;
    const halfW = tagW / 2;
    if (tagH + PROJECT_TAG_GUTTER_PX * 2 > viewport.height) {
      hideTag(maxTagW);
      return;
    }
    const cam = this.camera.transform;
    const midGx = (rug.minGx + rug.maxGx) / 2;
    const midGz = (rug.minGz + rug.maxGz) / 2;
    const aboveDy = -(PROJECT_TAG_GAP_PX + tagH);
    const sideCenterDy = -Math.round(tagH / 2);
    const candidates: Array<{ world: Vec2; dx?: number; dy: number }> = [
      // 1. Default diamond corners (preferred whenever unobstructed).
      { world: gridToWorld(rug.maxGx, rug.maxGz, 0, this.proj), dy: PROJECT_TAG_GAP_PX },
      { world: gridToWorld(rug.minGx, rug.minGz, 0, this.proj), dy: aboveDy },
      { world: gridToWorld(rug.minGx, rug.maxGz, 0, this.proj), dx: -Math.round(halfW * 0.4), dy: PROJECT_TAG_GAP_PX },
      { world: gridToWorld(rug.maxGx, rug.minGz, 0, this.proj), dx: Math.round(halfW * 0.4), dy: PROJECT_TAG_GAP_PX },
      // 2. Perimeter edge midpoints & side aisles (keeps multi-line dossier cards beside busy rugs).
      { world: gridToWorld(midGx, rug.maxGz, 0, this.proj), dx: -Math.round(halfW * 0.45), dy: PROJECT_TAG_GAP_PX + 8 },
      { world: gridToWorld(rug.maxGx, midGz, 0, this.proj), dx: Math.round(halfW * 0.45), dy: PROJECT_TAG_GAP_PX + 8 },
      { world: gridToWorld(rug.maxGx, midGz, 0, this.proj), dx: Math.round(halfW + 10), dy: sideCenterDy },
      { world: gridToWorld(rug.minGx, midGz, 0, this.proj), dx: -Math.round(halfW + 10), dy: sideCenterDy },
      { world: gridToWorld(rug.maxGx, rug.minGz, 0, this.proj), dx: Math.round(halfW + 8), dy: sideCenterDy },
      { world: gridToWorld(rug.minGx, rug.maxGz, 0, this.proj), dx: -Math.round(halfW + 8), dy: sideCenterDy },
      { world: gridToWorld(rug.maxGx, rug.maxGz, 0, this.proj), dx: Math.round(halfW * 0.85), dy: PROJECT_TAG_GAP_PX + 6 },
      { world: gridToWorld(rug.minGx, rug.maxGz, 0, this.proj), dx: -Math.round(halfW * 0.85), dy: PROJECT_TAG_GAP_PX + 6 },
      { world: gridToWorld(rug.maxGx, rug.minGz, 0, this.proj), dx: Math.round(halfW * 0.85), dy: PROJECT_TAG_GAP_PX + 6 },
      // 3. Outward open-terrace & wall-top aprons for larger cards when inner perimeter is busy.
      { world: gridToWorld(rug.minGx, midGz, 0, this.proj), dx: -Math.round(halfW * 0.7), dy: aboveDy - 8 },
      { world: gridToWorld(midGx, rug.minGz, 0, this.proj), dx: Math.round(halfW * 0.7), dy: aboveDy - 8 },
      { world: gridToWorld(rug.maxGx + 0.6, rug.maxGz + 0.6, 0, this.proj), dy: PROJECT_TAG_GAP_PX },
      { world: gridToWorld(rug.maxGx + 0.75, midGz, 0, this.proj), dx: Math.round(halfW * 0.9), dy: sideCenterDy },
      { world: gridToWorld(rug.minGx - 0.75, midGz, 0, this.proj), dx: -Math.round(halfW * 0.9), dy: sideCenterDy },
      { world: gridToWorld(midGx, rug.maxGz + 0.6, 0, this.proj), dx: -Math.round(halfW * 0.75), dy: PROJECT_TAG_GAP_PX + 8 },
      { world: gridToWorld(rug.maxGx, midGz, 0, this.proj), dx: Math.round(halfW * 0.85), dy: PROJECT_TAG_GAP_PX + 28 },
      { world: gridToWorld(rug.maxGx, rug.maxGz, 0, this.proj), dy: PROJECT_TAG_GAP_PX + 32 },
      { world: gridToWorld(rug.minGx, rug.minGz, 0, this.proj), dy: aboveDy - 24 },
    ];
    const minCenterX = halfW + PROJECT_TAG_GUTTER_PX;
    const maxCenterX = Math.max(minCenterX, visibleWidth - halfW - PROJECT_TAG_GUTTER_PX);
    const fitsViewport = (sx: number, sy: number): boolean =>
      sx - halfW >= PROJECT_TAG_GUTTER_PX &&
      sx + halfW <= visibleWidth - PROJECT_TAG_GUTTER_PX &&
      sy >= PROJECT_TAG_GUTTER_PX &&
      sy + tagH <= viewport.height - PROJECT_TAG_GUTTER_PX;
    const occluded = (sx: number, sy: number): boolean => {
      const x0 = sx - halfW;
      const x1 = sx + halfW;
      const y0 = sy;
      const y1 = sy + tagH;
      // Exact screen-space AABB check against measured HUD pills, docks, minimap, menus, and open drawers/modals.
      for (const box of obstacles) {
        if (x1 >= box.x0 && x0 <= box.x1 && y1 >= box.y0 && y0 <= box.y1) return true;
      }
      // Exact world-space AABB intersection against full rendered character rigs and furniture sprites.
      const tl = this.camera.screenToWorld(x0, y0);
      const br = this.camera.screenToWorld(x1, y1);
      const minX = Math.min(tl.x, br.x);
      const maxX = Math.max(tl.x, br.x);
      const minY = Math.min(tl.y, br.y);
      const maxY = Math.max(tl.y, br.y);
      return layers.characters.intersectsWorldRect(minX, minY, maxX, maxY) || layers.furniture.intersectsWorldRect(minX, minY, maxX, maxY);
    };
    const resolveCandidate = (candidate: { world: Vec2; dx?: number; dy: number }, clampX: boolean): { x: number; y: number } => {
      const p = worldToScreen(candidate.world.x, candidate.world.y, cam);
      const rawX = p.x + (candidate.dx ?? 0);
      return {
        x: clampX ? Math.min(maxCenterX, Math.max(minCenterX, rawX)) : rawX,
        y: p.y + candidate.dy,
      };
    };
    const commit = (idx: number, x: number, y: number): void => {
      this.hoveredTagCandidateIdx = idx;
      this.activeProjectTagRect = { x0: x - halfW, y0: y, x1: x + halfW, y1: y + tagH };
      this.writeAnchor(key, x, y, true, 0, Math.round(maxTagW), 0);
      this.revalidatePodCorridor();
    };
    // Keep the active candidate sticky for this hovered pod while it stays unobstructed (prevents bob-driven flicker).
    if (this.hoveredTagCandidateIdx !== null) {
      const rawIdx = this.hoveredTagCandidateIdx < candidates.length ? this.hoveredTagCandidateIdx : this.hoveredTagCandidateIdx - candidates.length;
      const clampX = this.hoveredTagCandidateIdx >= candidates.length;
      const chosen = candidates[rawIdx];
      if (chosen) {
        const { x, y } = resolveCandidate(chosen, clampX);
        if (fitsViewport(x, y) && !occluded(x, y)) {
          commit(this.hoveredTagCandidateIdx, x, y);
          return;
        }
      }
    }
    // Pass 1: natural perimeter/apron candidates. Pass 2: horizontally clamped candidates for narrow viewports.
    for (let pass = 0; pass < 2; pass += 1) {
      const clampX = pass === 1;
      for (let idx = 0; idx < candidates.length; idx += 1) {
        const candidate = candidates[idx];
        if (!candidate) continue;
        const { x, y } = resolveCandidate(candidate, clampX);
        if (!fitsViewport(x, y)) continue;
        if (!occluded(x, y)) {
          commit(clampX ? candidates.length + idx : idx, x, y);
          return;
        }
      }
    }
    // Every candidate collides with foreground sprites or HUD chrome: hide while preserving `maxTagW` (avoids ResizeObserver bounce).
    hideTag(maxTagW);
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
    if (this.camera.update(dt, this.reduceMotion)) {
      this.cameraDirty = true;
      // Clear stale hover whenever wheel, pinch, drag pan, fling, or keyboard pan moves the camera.
      this.clearHoverState();
    }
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
    // Revalidate stationary rig hover if a character moved out from under the pointer.
    if (layers.characters.movedLastFrame && this.rigHoverSeatId !== null && this.lastPointer !== null) {
      const hit = this.hitTestScreen(this.lastPointer.x, this.lastPointer.y);
      if (hit?.kind !== "seat" || hit.seatId !== this.rigHoverSeatId) {
        this.hoverSignature = hit ? JSON.stringify(hit) : "";
        this.layers?.furniture.setHover(hit);
        this.rigHoverSeatId = hit?.kind === "seat" ? hit.seatId : null;
        this.syncSeatHover();
      }
    }
    this.tickPodHover();
    this.tickSeatHover();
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
  private writeAnchor(
    key: string,
    x: number,
    y: number,
    visible: boolean,
    angleRad: number,
    maxWidth: number = 0,
    tailOffsetX: number = 0,
  ): void {
    let anchor = this.overlayFrame.get(key);
    if (!anchor) {
      anchor = { x, y, visible, angleRad, maxWidth, tailOffsetX };
      this.overlayFrame.set(key, anchor);
    } else {
      anchor.x = x;
      anchor.y = y;
      anchor.visible = visible;
      anchor.angleRad = angleRad;
      anchor.maxWidth = maxWidth;
      anchor.tailOffsetX = tailOffsetX;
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
      if (item.kind === "project_tag") {
        this.placeProjectTag(item.key, item.projectId, viewport);
        continue;
      }
      if (item.kind === "subagent_badge") {
        place(item.key, layers.characters.getSubagentAnchor(item.seatId, item.childId)?.headTop ?? null, 0, -2);
        continue;
      }
      const anchor = layers.characters.getSeatAnchor(item.seatId);
      switch (item.kind) {
        case "nameplate": {
          if (!item.hovered) {
            place(item.key, anchor?.feet ?? null, 0, 10);
            break;
          }
          const world = anchor?.feet ?? null;
          const { rects: obstacles, hasModalScrim } = this.readHudObstacles();
          const visibleWidth = Math.max(0, viewportWidth - this.rightInsetPx);
          const usableWidth = Math.max(0, visibleWidth - NAMEPLATE_GUTTER_PX * 2);
          if (hasModalScrim || !world || usableWidth < 160) {
            this.writeAnchor(item.key, HIDDEN_ANCHOR.x, HIDDEN_ANCHOR.y, false, 0);
            break;
          }
          const p = worldToScreen(world.x, world.y, cam);
          const occludedByDrawer = this.rightInsetPx > 0 && p.x > visibleWidth;
          if (occludedByDrawer || !isPointInViewport({ x: p.x, y: p.y }, { width: visibleWidth, height: viewportHeight }, 72)) {
            this.writeAnchor(item.key, HIDDEN_ANCHOR.x, HIDDEN_ANCHOR.y, false, 0);
            break;
          }
          const maxCardW = Math.round(Math.min(NAMEPLATE_CARD_MAX_W, usableWidth));
          const measured = this.hoveredPlateMeasuredFor === item.seatId;
          const cardW = measured ? Math.min(maxCardW, Math.max(180, this.hoveredPlateSize.width)) : maxCardW;
          const cardH = measured ? Math.max(88, this.hoveredPlateSize.height) : 164;
          const halfW = cardW / 2;
          const minX = halfW + NAMEPLATE_GUTTER_PX;
          const maxX = Math.max(minX, visibleWidth - halfW - NAMEPLATE_GUTTER_PX);
          const clampedX = Math.min(maxX, Math.max(minX, p.x));
          // Compute unobstructed top/bottom safe margins from HUD bars & tablet bottom sheets (never inflate over bottom sheets).
          let topSafe = 56;
          let bottomSafe = viewportHeight - 88;
          for (const box of obstacles) {
            const overlapsX = clampedX + halfW >= box.x0 && clampedX - halfW <= box.x1;
            if (!overlapsX) continue;
            if (box.y1 >= viewportHeight - 24 && box.y0 > 24) {
              bottomSafe = Math.min(bottomSafe, Math.floor(box.y0 - 4));
            } else if (box.y0 <= 24 && box.y1 < viewportHeight * 0.45) {
              topSafe = Math.max(topSafe, Math.ceil(box.y1 + 4));
            }
          }
          bottomSafe = Math.min(viewportHeight - NAMEPLATE_GUTTER_PX, bottomSafe);
          if (bottomSafe - topSafe < cardH) {
            // Unobstructed band is too short for the expanded card (e.g. tall tablet bottom sheet): hide anchor cleanly.
            this.writeAnchor(item.key, HIDDEN_ANCHOR.x, HIDDEN_ANCHOR.y, false, 0);
            break;
          }
          const belowY = p.y + 10;
          const headScreenY = anchor ? worldToScreen(anchor.headTop.x, anchor.headTop.y, cam).y : p.y - 64;
          const aboveY = headScreenY - 10 - cardH;
          let clampedY = belowY;
          if (belowY + cardH > bottomSafe && aboveY >= topSafe) {
            clampedY = aboveY;
          } else {
            clampedY = Math.max(topSafe, Math.min(bottomSafe - cardH, belowY));
          }
          this.writeAnchor(item.key, clampedX, clampedY, true, 0, maxCardW, 0);
          break;
        }
        case "bubble": {
          const world = anchor?.headTop ?? null;
          const visibleWidth = Math.max(0, viewportWidth - this.rightInsetPx);
          const usableWidth = Math.max(0, visibleWidth - BUBBLE_EDGE_GUTTER_PX * 2);
          if (!world || usableWidth < 96) {
            this.writeAnchor(item.key, HIDDEN_ANCHOR.x, HIDDEN_ANCHOR.y, false, 0);
            break;
          }
          const p = worldToScreen(world.x, world.y, cam);
          const y = p.y - 12;
          // Suppress bubbles for speakers occluded behind an open right-hand drawer or off-screen.
          const occludedByDrawer = this.rightInsetPx > 0 && p.x > visibleWidth;
          const visible = !occludedByDrawer && isPointInViewport({ x: p.x, y }, { width: visibleWidth, height: viewportHeight }, 48);
          if (!visible) {
            this.writeAnchor(item.key, HIDDEN_ANCHOR.x, HIDDEN_ANCHOR.y, false, 0);
            break;
          }
          const bubbleMaxW = Math.min(BUBBLE_MAX_HALF_W * 2, usableWidth);
          const halfW = bubbleMaxW / 2;
          const minX = halfW + BUBBLE_EDGE_GUTTER_PX;
          const maxX = Math.max(minX, visibleWidth - halfW - BUBBLE_EDGE_GUTTER_PX);
          const clampedX = Math.min(maxX, Math.max(minX, p.x));
          // Pass true head offset relative to clamped center; CSS `clamp` inside the button bounds it to actual rendered width.
          const tailOffsetX = Math.round(Math.max(-bubbleMaxW, Math.min(bubbleMaxW, p.x - clampedX)));
          this.writeAnchor(item.key, clampedX, y, true, 0, Math.round(bubbleMaxW), tailOffsetX);
          break;
        }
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
    this.hudObstacleCache = null;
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
      onPointerDown: () => this.clearHoverState(),
      onHover: (sx, sy, hit) => this.handleHover(sx, sy, hit),
      onClick: (hit, sx, sy) => this.handleClick(hit, sx, sy),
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
    if (signature === this.hoverSignature) {
      if (!this.isHoverBlocked() && hit?.kind === "seat") {
        this.seatHover.keepOpen();
      }
      if (!this.isHoverBlocked() && hit?.kind === "pod_rug" && sx >= 0) {
        this.lastRugHoverScreen = { x: sx, y: sy };
      }
      // Keep carpet hover alive while crossing open floor along the corridor to an apron tag.
      if (!this.isHoverBlocked() && this.hoveredPodId !== null && (hit === null || hit.kind === "tile")) {
        if (sx >= 0 && this.isPointerInTagCorridor(sx, sy, this.hoveredPodId)) {
          this.podHover.keepOpen();
        } else if (this.rugHoverPodId === null && this.tagHoverPodId === null) {
          this.podHover.armRelease(POD_HOVER_GRACE_MS, CampusEngine.monotonicNowMs());
        }
      }
      return;
    }
    this.hoverSignature = signature;
    this.layers?.furniture.setHover(hit);
    if (this.isHoverBlocked()) {
      this.clearPodHover();
      this.clearSeatHover();
    } else {
      if (hit?.kind === "seat") {
        this.rigHoverSeatId = hit.seatId;
        this.syncSeatHover();
      } else {
        this.rigHoverSeatId = null;
        this.syncSeatHover();
      }
      if (hit?.kind === "pod_rug") {
        if (this.plateHoverSeatId === null) {
          this.rugHoverPodId = hit.projectId;
          if (sx >= 0) this.lastRugHoverScreen = { x: sx, y: sy };
          this.syncPodHover();
        }
      } else if (hit !== null && hit.kind !== "tile") {
        // Moving onto a foreground character, station, or pod table dismisses the carpet tag immediately.
        this.clearPodHover();
      } else {
        this.rugHoverPodId = null;
        if (this.hoveredPodId !== null && sx >= 0 && this.isPointerInTagCorridor(sx, sy, this.hoveredPodId)) {
          this.podHover.keepOpen();
        } else {
          this.syncPodHover();
        }
      }
    }
    this.callbacks.onHoverChange?.(hit);
  }

  private handleClick(hit: CampusHitResult | null, sx: number, sy: number): void {
    const cb = this.callbacks;
    if (this.build.enabled) {
      const pickUp = hit?.kind === "object" ? hit.objectId : hit?.kind === "pod_rug" ? this.carpetObjectAt(hit.projectId, sx, sy) : null;
      if (pickUp) cb.onBuildPickUp?.(pickUp);
      return;
    }
    switch (hit?.kind) {
      case "seat":
        this.clearHoverState();
        cb.onSelectSeat?.(hit.seatId);
        return;
      case "subagent":
        this.clearHoverState();
        cb.onSelectSubagent?.(hit.parentSeatId, hit.childId);
        return;
      case "object":
        this.clearHoverState();
        cb.onSelectObject?.(hit.objectId);
        cb.onInspectStation?.(hit.objectId);
        return;
      case "pod_table":
        this.clearHoverState();
        cb.onOpenProjectTalk?.(hit.projectId);
        return;
      case "pod_rug":
        this.clearHoverState();
        cb.onOpenProjectShowcase?.(hit.projectId);
        return;
      default: {
        const sel = this.scene.selection;
        if (sel.seatId) cb.onSelectSeat?.(null);
        if (sel.objectId) cb.onSelectObject?.(null);
      }
    }
  }

  /** The pod's own Project Carpet object under a screen point (Build Mode pick-up), if it has one. */
  private carpetObjectAt(projectId: ProjectId, sx: number, sy: number): ObjectId | null {
    const pack = this.pack;
    if (!pack) return null;
    const world = this.camera.screenToWorld(sx, sy);
    const g = worldToGrid(world.x, world.y, this.proj);
    const carpet = this.index.objects.find(
      (o) => o.kind === "rug_pod" && o.projectId === projectId && boundsContainTile(rugBounds(o, pack.furniture), g.gx, g.gz),
    );
    return carpet?.id ?? null;
  }

  private handleDragStart(hit: CampusHitResult, sx: number, sy: number): boolean {
    const layers = this.layers;
    if (!layers) return false;
    if (this.build.enabled) {
      if (hit.kind !== "object") return false;
      const obj = this.index.objectsById.get(hit.objectId);
      if (!obj) return false;
      this.clearHoverState();
      this.objectDragId = obj.id;
      this.localDraft = { assetId: obj.assetId, stationKind: obj.kind, rot: normalizeRot(obj.rot), movingObjectId: obj.id };
      layers.furniture.setMovingObject(obj.id);
      this.callbacks.onBuildPickUp?.(obj.id);
      this.updateBuildPreview(sx, sy);
      return true;
    }
    if (hit.kind !== "seat") return false;
    if (!layers.characters.beginSeatDrag(hit.seatId, this.dragWorldPoint({ x: sx, y: sy }))) return false;
    this.clearHoverState();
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
        } else if (this.hoveredSeatId !== null || this.hoveredPodId !== null || this.seatHover.hasWork || this.podHover.hasWork) {
          this.clearHoverState();
        }
        return;
      }
      if ((event.key === "r" || event.key === "R") && this.build.enabled && !event.ctrlKey && !event.metaKey && !event.altKey) {
        if (this.localDraft) {
          this.localDraft = { ...this.localDraft, rot: nextRot(this.localDraft.rot) };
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
      if (!item || !seatPlacementFor(item, obj)) continue;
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
    const moving = draft.movingObjectId ? this.index.objectsById.get(draft.movingObjectId) : undefined;
    const draftMetadata: Record<string, unknown> =
      moving?.metadata ??
      (draft.stationKind === "rug_pod" ? { ...draftRugFootprint(pack.furniture) } : {});
    const cells = placementCells(pack.furniture, {
      kind: draft.stationKind,
      assetId: draft.assetId,
      gx: tile.gx,
      gz: tile.gz,
      rot: draft.rot,
      metadata: draftMetadata,
    });
    // Project Carpets lie under furniture: they neither block nor get blocked by it.
    const occupancy =
      draft.stationKind === "rug_pod" ? new Map<string, ObjectId>() : this.furnitureOccupancy(pack.furniture, draft.movingObjectId);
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

  /** Cells claimed by solid furniture and the Pods' Guild Tables. */
  private furnitureOccupancy(furniture: FurnitureManifest, excludeObjectId: ObjectId | null): Map<string, ObjectId> {
    const occupancy = buildOccupancy(this.index.objects, furniture, excludeObjectId);
    for (const table of this.podTables) occupancy.set(cellKey(table.tile.gx, table.tile.gz), `pod-table:${table.projectId}`);
    return occupancy;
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

  /** Single entry point to `"ready"`: ensures the ticker is running and overlays are positioned (P1 #6). */
  private enterReadyState(): void {
    const app = this.app;
    if (this.destroyed || this.contextLost || !app || !this.layers) return;
    if (!app.ticker.started) app.ticker.start();
    this.setStatus("ready");
    this.pushOverlayFrame();
  }

  private attachContextHandlers(canvas: HTMLCanvasElement): () => void {
    const onLost = (event: Event): void => {
      event.preventDefault();
      this.contextGen += 1;
      this.contextLost = true;
      this.needsContextRestore = true;
      this.clearHoverState();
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
   * restarts the ticker; the newer restore owns recovery.
   */
  private async restoreAfterContextLoss(gen: number): Promise<void> {
    if (this.destroyed || gen !== this.contextGen) return;
    const isCurrent = (): boolean => !this.destroyed && gen === this.contextGen;
    this.setStatus("restoring");
    // Still loading: keep `needsContextRestore = true` so `mount()` finishes recovery once layers exist.
    if (!this.layers) {
      this.contextLost = false;
      return;
    }
    try {
      await this.loader.reloadAllAfterContextRestore(isCurrent);
    } catch (error) {
      if (isLoaderDestroyedError(error) || !isCurrent()) return;
      console.warn("[campus] texture restore failed; continuing with available sources", error);
    }
    if (!isCurrent()) return;
    this.contextLost = false;
    this.needsContextRestore = false;
    const layers = this.layers;
    if (!layers) return;
    layers.tileMap.rebuildGraphics();
    layers.furniture.rebuildGraphics();
    layers.characters.rebuildGraphics();
    layers.lighting.rebuildGraphics();
    this.applyScene();
    this.enterReadyState();
  }
}
