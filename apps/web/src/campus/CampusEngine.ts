/**
 * `CampusEngine`: owns the Three.js `WebGLRenderer` and orchestrates every subsystem of the PCR-style
 * 2.5D Guildhouse (room, furniture, characters, Build ghost, FX, lighting, fixed iso camera).
 * React never sees a Three.js object: it talks to the engine through this imperative API, typed
 * callbacks and the React-free `OverlayChannel`.
 *
 * The room is composed in real 3D space and rendered through a fixed 2:1 `OrthographicCamera` with
 * crisp 2D anime art, in four explicit passes per frame:
 * 1. backdrop (painter-ordered floor: slab, tiles, carpets, shafts, cables, grid),
 * 2. walls (the pack's back-wall art on the real wall planes, 2-pass alpha),
 * 3. decals (painter-ordered floor decals: highlights, contact shadows, rings, FX floor glows),
 *    after clearing depth so the walls can never occlude an interior sprite,
 * 4. world (furniture, chairs, characters and FX as camera-facing 2-pass sprite planes sorted per
 *    pixel by the hardware depth buffer, then lamp glows, the Build Mode ghost overlay and the
 *    mood wash).
 *
 * Coordinates: scene units are floor tiles (`x = gx`, `z = gz`, `y` up). Public "world" APIs
 * (`focusWorldPoint`, bookmarks, camera view state) keep the 2:1 iso world-px space of `IsoMath`; the
 * orthographic camera maps both pixel-identically, so HUD consumers such as the minimap and every DOM
 * overlay stay exact.
 */
import type { AgentOuting, GridCoord, MintState, ObjectId, ProjectId, SeatId, TownObject, TownTile, TreatRecord } from "@acr/shared-types";
import { COIN_MINT_ASSET_ID } from "@acr/shared-types";
import { NoToneMapping, SRGBColorSpace, Scene, WebGLRenderer } from "three";

import { isCanvasHotkeyAllowed } from "../hooks";
import { translateCurrent } from "../i18n";
import { isLastProjectAnchor } from "../services";
import { DEFAULT_GUILD_THEME, DEFAULT_GRAPHICS_QUALITY, pushToast, seatVisualFamily, type GraphicsQuality } from "../ui";
import { ArcadeScreenController, type ArcadeScreenHandle } from "./arcade/ArcadeScreenController";
import { arcadeGameForTheme, FrameLagMonitor } from "./arcade/arcadeBudget";
import { arcadeRuntimeNow } from "./arcade/arcadeLoader";
import { AssetPackLoader, isLoaderDestroyedError, type LoadedAssetPack } from "./AssetPackLoader";
import { CoinCampusFx } from "./coins/CoinCampusFx";
import { mintVisualAt, msUntilMintStep } from "./coins/mintModel";
import { OutingDirector } from "./coins/OutingDirector";
import { treatPerformance } from "./coins/treatChoreography";
import { BuildGhost, type GhostPodSnap } from "./BuildGhost";
import { CameraController, type ScreenPoint } from "./CameraController";
import { getDevicePref, onDevicePrefChange } from "../stores/devicePrefs";
import { CharacterLayer, type DropMarker } from "./CharacterLayer";
import { DEFAULT_CONTACT_SHADOW } from "./constants";
import {
  characterDragSeatId,
  landedDropTarget,
  nearestFreeFloorPoint,
  planDragLanding,
  resolveDropTarget,
  type DragLanding,
} from "./dragLanding";
import { TYPING_PAUSE_MS, advanceFrameDeadline, fpsCapOf, pixelRatioForViewport, shouldRenderFrame, simulationSteps, targetFpsFor } from "./framePacing";
import { FurnitureLayer } from "./FurnitureLayer";
import { furnitureActionFor } from "./functionalFurniture";
import {
  baseFootprint,
  buildOccupancy,
  carpetAt,
  centerGrabOffsetForObject,
  draftRugFootprint,
  grabOffsetForObject,
  placementCells,
  resolveItemSpec,
  rotateBuildDraft,
  RUG_MAX_SPAN,
  rugBounds,
  seatPlacementFor,
  validatePlacement,
} from "./furnitureGeometry";
import { DEFAULT_HOVER_TIP_DELAY_MS, HoverCardController, clampHoverTipDelayMs } from "./hoverTiming";
import { emoteForEmotion, emoteFromName, resolveErrandTarget, type SeatCampusAction } from "./agentActions";
import { collectErrandSpots, collectIdleDecorSpots } from "./idleLife";
import { InputRouter } from "./InputRouter";
import {
  DEFAULT_ISO,
  anchorTurnedInPlace,
  boundsContainTile,
  boundsOfCells,
  cellKey,
  cellsOfBounds,
  computeOffscreenEdgeArrow,
  createIsoProjection,
  isPointInViewport,
  normalizeRot,
  type IsoProjection,
} from "./IsoMath";
import { LightingRig } from "./LightingRig";
import { OverlayChannel } from "./OverlayChannel";
import { buildOverlayItems, resolveApprovalSealAnchor } from "./overlayProjection";
import { palettesEqual, parseHexColor, resolveCampusPalette, type CampusPalette } from "./palette";
import { PaperAirplaneFx, type FxSeatLocator } from "./PaperAirplaneFx";
import {
  computePodLayouts,
  computeSeatHome,
  indexScene,
  isStationCompatible,
  seatAnimationState,
  type PodLayout,
  type SceneIndex,
  type SeatHome,
} from "./sceneModel";
import { fitProjectTagBetweenHud } from "./projectTagPlacement";
import {
  computeResizedRugBounds,
  cursorForRugResize,
  pickBestRugResizeHit,
  protectedCarpetStationCells,
  rugBoundsEqual,
  rugChangeDropsProtectedStations,
  type RugResizeEdge,
} from "./rugResize";
import { clamp } from "./SpringPhysics";
import { TileMapLayer, type BuildRugHandleTarget } from "./TileMapLayer";
import { isWallStyle } from "./wallStyles";
import {
  EMPTY_CAMPUS_SELECTION,
  type BuildModeState,
  type BellTagOverlayItem,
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
  type FurnitureItemSpec,
  type FurnitureManifest,
  type GridBounds,
  type GridPoint,
  type GuildTheme,
  type LightingMood,
  type MentionSpotlightTarget,
  type MinimapMarker,
  type MinimapRug,
  type MinimapState,
  type MinimapStatusTone,
  type OverlayAnchor,
  type PaperAirplaneFlight,
  type RendererStatus,
  type Vec2,
  type Vec3,
} from "./types";
import { compareTransparentRenderItems, CUTOUT_ALPHA_TEST, ROOM_HEIGHTS } from "./world3d";

export interface CampusEngineOptions {
  callbacks?: CampusActionCallbacks;
  guildTheme?: GuildTheme;
  lightingMood?: LightingMood;
  reduceMotion?: boolean;
  graphicsQuality?: GraphicsQuality;
  idleWanderingEnabled?: boolean;
  showSpeechBubbles?: boolean;
  showNameplates?: "always" | "hover";
  hoverTipDelayMs?: number;
  /** Dev-only: play a walk animation from the prior position to the drop target (always false in production). */
  walkOnDrop?: boolean;
  /** Whether character drag/drop interactions are enabled (false on view-only canvases like Pocket preview). */
  characterDropEnabled?: boolean;
}

/** Developer affordances are compiled out of production bundles. */
const DEV_TOOLS_ENABLED = import.meta.env.DEV;

/** Render passes, drawn in this order each frame (see the module doc). */
interface RenderPasses {
  backdrop: Scene;
  walls: Scene;
  decals: Scene;
  world: Scene;
}

interface EngineLayers {
  passes: RenderPasses;
  tileMap: TileMapLayer;
  furniture: FurnitureLayer;
  characters: CharacterLayer;
  ghost: BuildGhost;
  fx: PaperAirplaneFx;
  lighting: LightingRig;
}

/** A held character's feet float this high above the floor (its shadow marks the landing point). */
const DRAG_LIFT_UNITS = 0.55;
/** A drop whose landing point is this close (tiles) to a station's seat anchor targets that station. */
const DROP_SEAT_SNAP_TILES = 0.7;
const OCCUPIED_SEAT_SNAP_TILES = 0.35;
/** Fallback grab height (scene units above the feet) before a rig reports its own. */
const DEFAULT_DRAG_HANG_UNITS = 1.1;
/** Composer-origin `@mention` tethers start this high above the floor. */
const SCREEN_TETHER_HEIGHT = 1.6;
const CAMERA_NOTIFY_INTERVAL_S = 0.1;
/** Minimap refresh cadence while something actually changed (event-driven, never polled). */
const MINIMAP_NOTIFY_INTERVAL_S = 0.1;
const HIDDEN_ANCHOR: Readonly<OverlayAnchor> = Object.freeze({ x: 0, y: 0, visible: false, angleRad: 0, maxWidth: 0, tailOffsetX: 0 });
/**
 * A released Project Carpet hover lingers this long (ms), so the pointer can cross from the carpet onto
 * its floating DOM tag (which fires the canvas `pointerleave` first) without dismissing the tag.
 */
const POD_HOVER_GRACE_MS = 320;
/** Time to move the pointer from a piece of furniture up onto its quick actions. */
const BUILD_ACTIONS_GRACE_MS = 900;
/** Delay before switching quick actions to a neighboring piece crossed inside the upward corridor. */
const BUILD_ACTIONS_CORRIDOR_SWITCH_MS = 450;
/** Corridor padding (CSS px) keeping quick actions locked while moving toward the floating bar. */
const BUILD_ACTIONS_CORRIDOR_PAD_PX = 20;
/** How long a blocked turn shows its red footprint. */
const BLOCKED_TURN_FLASH_MS = 900;
/** Short hover grace (ms) while crossing between a character rig and its expanded DOM stats card. */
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

/** Integer Bresenham line cells from `(x0, z0)` to `(x1, z1)` inclusive so fast drags never skip floor tiles. */
function bresenhamGridLine(x0: number, z0: number, x1: number, z1: number): Array<{ gx: number; gz: number }> {
  const cells: Array<{ gx: number; gz: number }> = [];
  let cx = x0;
  let cz = z0;
  const dx = Math.abs(x1 - x0);
  const dz = Math.abs(z1 - z0);
  const sx = x0 < x1 ? 1 : -1;
  const sz = z0 < z1 ? 1 : -1;
  let err = dx - dz;
  const maxSteps = dx + dz + 1;
  for (let i = 0; i <= maxSteps; i += 1) {
    cells.push({ gx: cx, gz: cz });
    if (cx === x1 && cz === z1) break;
    const e2 = 2 * err;
    if (e2 > -dz) {
      err -= dz;
      cx += sx;
    }
    if (e2 < dx) {
      err += dx;
      cz += sz;
    }
  }
  return cells;
}

/**
 * Sample integer Bresenham line cells from `lastTile` to `target` (filtering to `walkable`) while
 * ALWAYS advancing `nextLastTile` to `target` (including void samples!) so dragging across a void
 * gap never paints an unintended walkable interior chord.
 */
export function sampleBrushStrokeSegment(
  lastTile: { gx: number; gz: number } | null,
  target: { gx: number; gz: number },
  walkable: ReadonlySet<string>,
): { cells: Array<{ gx: number; gz: number }>; nextLastTile: { gx: number; gz: number } } {
  const raw = lastTile !== null ? bresenhamGridLine(lastTile.gx, lastTile.gz, target.gx, target.gz) : [target];
  return {
    cells: raw.filter((cell) => walkable.has(cellKey(cell.gx, cell.gz))),
    nextLastTile: { gx: target.gx, gz: target.gz },
  };
}

/** Max deduplicated tiles accumulated in one atomic floor-brush drag stroke (matches batch cap). */
const MAX_FLOOR_BRUSH_STROKE_TILES = 256;

/**
 * Accumulate walkable, deduplicated floor cells for a brush drag stroke WITHOUT short-circuiting
 * on pre-queue tile kinds (the serialized store FIFO decides true no-ops against live post-queue state).
 */
export function accumulateBrushStrokeCells(
  stroke: Map<string, TownTile>,
  lineCells: ReadonlyArray<{ gx: number; gz: number }>,
  walkable: ReadonlySet<string>,
  tilesByCell: ReadonlySet<string>,
  assetId: string,
  maxTiles = MAX_FLOOR_BRUSH_STROKE_TILES,
): { addedAny: boolean; capBlocked: boolean } {
  let addedAny = false;
  let capBlocked = false;
  for (const cell of lineCells) {
    const key = cellKey(cell.gx, cell.gz);
    if (stroke.has(key)) continue;
    if (!walkable.has(key) || !tilesByCell.has(key)) continue;
    if (stroke.size >= maxTiles) {
      capBlocked = true;
      break;
    }
    stroke.set(key, { gx: cell.gx, gz: cell.gz, tileKind: assetId, variant: null });
    addedAny = true;
  }
  return { addedAny, capBlocked };
}

export class CampusEngine {
  /** DOM overlay feed (items + per-frame anchors). */
  readonly overlay = new OverlayChannel();

  private renderer: WebGLRenderer | null = null;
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
  private guildTheme: GuildTheme;
  private themeGen = 0;
  private vignetteCleanup: (() => void) | null = null;
  private mood: LightingMood;
  private reduceMotion: boolean;
  private graphicsQuality: GraphicsQuality;
  private idleWanderingEnabled: boolean;
  private showSpeechBubbles: boolean;
  private showNameplates: "always" | "hover";
  private unreadBySeat: Readonly<Record<SeatId, number>> = {};
  private documentHidden = typeof document !== "undefined" ? document.hidden : false;
  private occluded = false;
  private readonly touchDevice = typeof window !== "undefined" && typeof window.matchMedia === "function" && window.matchMedia("(pointer: coarse)").matches;
  private windowFocused = typeof document !== "undefined" && typeof document.hasFocus === "function" ? document.hasFocus() : true;
  private nextRenderDeadlineMs: number | null = null;
  private renderTargetFps = 0;
  private renderDirty = true;
  private interactionBoostUntilMs = 0;
  private lastTextInputMs = Number.NEGATIVE_INFINITY;
  private sceneRevision = 0;
  private staticPassesDirty = true;
  private readonly occlusionCache = new Map<string, { occluded: boolean; atMs: number; sceneRev: number }>();
  private build: BuildModeState = { enabled: false, draft: null };
  private localDraft: BuildPlacementDraft | null = null;
  private buildPreview: BuildPlacementPreview | null = null;
  private objectDragId: ObjectId | null = null;
  private tileBrushActive = false;
  private tileBrushAssetId: string | null = null;
  private tileBrushLastTile: { gx: number; gz: number } | null = null;
  private tileBrushCapNotified = false;
  private readonly tileBrushStroke = new Map<string, TownTile>();
  /** A Project Carpet being drawn by dragging: the tile the press began on, and whether the pointer has left it. */
  private rugDraw: { anchor: { gx: number; gz: number }; dragged: boolean } | null = null;
  /** Build Mode: a placed Project Carpet being resized directly by dragging an edge or corner handle. */
  private rugResizeDrag: {
    objectId: ObjectId;
    projectId: ProjectId | null;
    startBounds: GridBounds;
    edge: RugResizeEdge;
    protectedCells: GridCoord[];
  } | null = null;
  private buildRugTarget: BuildRugHandleTarget | null = null;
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
  /** Last pointer position of an active character drag (re-aims the hold when camera or snapshot changes). */
  private dragScreen: Vec2 | null = null;
  /** Floor drop preview under the held character (refreshed when other characters move). */
  private floorPreview: { target: CampusDropTarget; release: GridPoint; point: GridPoint } | null = null;
  private walkOnDrop: boolean;
  private characterDropEnabled: boolean;
  private lastFrameMs: number | null = null;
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
  /** Quest Bell under the pointer (outside Build Mode): shows which project's quests it rings. */
  private hoveredBellId: ObjectId | null = null;
  private hoveredTipObjectId: ObjectId | null = null;
  /** Build Mode: the furniture whose quick actions are showing, and whether the pointer is on them. */
  private buildActionsObjectId: ObjectId | null = null;
  private buildActionsHovered = false;
  /** A click or tap keeps the quick actions open with no pointer over them (touch has no hover). */
  private buildActionsPinned = false;
  /** Keeps the bar where it is after a turn moved the piece's top, as an offset from the projected world origin. */
  private buildActionsHold: { dx: number; dy: number } | null = null;
  private buildActionsAnchor: { x: number; y: number } | null = null;
  private lastBuildObjectHoverScreen: { x: number; y: number } | null = null;
  private buildActionsTimer: ReturnType<typeof setTimeout> | null = null;
  private buildActionsSwitchTimer: ReturnType<typeof setTimeout> | null = null;
  private buildActionsPendingObjectId: ObjectId | null = null;
  private blockedTurnTimer: ReturnType<typeof setTimeout> | null = null;
  private readonly podHover = new HoverCardController<ProjectId>();
  /** Character hover/focus sources: 3D character billboard, DOM nameplate pointer hover, and keyboard focus. */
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
  /** Guild coin economy: Mint state, outings and the effects that draw them. */
  private coinMint: MintState | null = null;
  private coinOutings: readonly AgentOuting[] = [];
  private coinClockSkewMs = 0;
  private coinFx: CoinCampusFx | null = null;
  private mintObjectId: ObjectId | null = null;
  private mintSignature = "";
  private mintCheckTimer = 0;
  private mintBubbleHovered = false;
  private readonly outingDirector = new OutingDirector();
  private readonly arcadeScreens = new ArcadeScreenController(() => {
    this.refreshOverlayItems();
    this.markRenderDirty();
  });
  private readonly frameLag = new FrameLagMonitor();
  /** Outings that arrived before the characters existed are replayed once they do. */
  private coinOutingsApplied = false;
  /** One timer for the next coin moment a still room would miss (tray step or bubble, an arcade note ending). */
  private coinWakeTimer: ReturnType<typeof setTimeout> | null = null;
  private coinWakeAtMs: number | null = null;

  constructor(options: CampusEngineOptions = {}) {
    this.callbacks = options.callbacks ?? {};
    this.guildTheme = options.guildTheme ?? DEFAULT_GUILD_THEME;
    this.mood = options.lightingMood ?? "morning";
    this.reduceMotion = options.reduceMotion ?? false;
    this.graphicsQuality = options.graphicsQuality ?? DEFAULT_GRAPHICS_QUALITY;
    this.idleWanderingEnabled = options.idleWanderingEnabled ?? true;
    this.showSpeechBubbles = options.showSpeechBubbles ?? true;
    this.showNameplates = options.showNameplates ?? "always";
    this.hoverTipDelayMs = clampHoverTipDelayMs(options.hoverTipDelayMs ?? DEFAULT_HOVER_TIP_DELAY_MS);
    this.walkOnDrop = DEV_TOOLS_ENABLED && (options.walkOnDrop ?? false);
    this.characterDropEnabled = options.characterDropEnabled ?? Boolean(options.callbacks?.onCharacterDrop);
    this.palette = resolveCampusPalette();
    this.loader = new AssetPackLoader(this.palette, this.guildTheme);
  }

  get rendererStatus(): RendererStatus {
    return this.status;
  }

  /** Live manual floor-drop coordinates and active pack furniture manifest (for Build Mode presets & imports). */
  getLayoutContext(): { manualFloorPoints: GridPoint[]; furnitureManifest: FurnitureManifest | null } {
    return {
      manualFloorPoints: this.layers?.characters.getManualFloorPoints() ?? [],
      furnitureManifest: this.pack?.furniture ?? null,
    };
  }

  // ── lifecycle ─────────────────────────────────────────────────────────────

  async mount(host: HTMLElement): Promise<void> {
    if (this.renderer || this.destroyed) return;
    this.host = host;
    this.setStatus("booting");
    let renderer: WebGLRenderer;
    try {
      renderer = new WebGLRenderer({
        antialias: this.graphicsQuality !== "eco",
        alpha: true,
        // Characters and things you can click mark the stencil so the dark mood wash spares them a little.
        stencil: true,
        powerPreference: "default",
      });
    } catch (error) {
      if (!this.destroyed) this.setStatus("failed");
      throw error;
    }
    const initialWidth = Math.max(1, Math.floor(host.clientWidth));
    const initialHeight = Math.max(1, Math.floor(host.clientHeight));
    renderer.setPixelRatio(
      pixelRatioForViewport(
        this.graphicsQuality,
        window.devicePixelRatio || 1,
        initialWidth,
        initialHeight,
        renderer.capabilities.maxTextureSize,
      ),
    );
    renderer.setSize(initialWidth, initialHeight);
    renderer.setClearColor(0x000000, 0);
    // Hand-drawn anime art is authored in sRGB: no tone mapping (never washed out or darkened).
    renderer.outputColorSpace = SRGBColorSpace;
    renderer.toneMapping = NoToneMapping;
    renderer.shadowMap.enabled = false;
    renderer.autoClear = false;
    renderer.setTransparentSort(compareTransparentRenderItems);
    this.renderer = renderer;
    const canvas = renderer.domElement;
    canvas.style.display = "block";
    canvas.style.touchAction = "none";
    canvas.tabIndex = -1;
    host.appendChild(canvas);
    // Before the (slow) asset preload: a context loss during loading must be observed and fenced.
    this.cleanups.push(this.attachContextHandlers(canvas));

    try {
      Object.assign(this.palette, resolveCampusPalette());
      const bootTheme = this.guildTheme;
      const pack = await this.loader.load();
      if (this.destroyed) return;
      this.pack = pack;
      this.proj = createIsoProjection(pack.furniture.projection.tileWidthPx, pack.furniture.projection.tileHeightPx);
      this.camera.setProjection(this.proj);
      this.loader.setAnisotropy(renderer.capabilities.getMaxAnisotropy());
      this.layers = this.buildLayers(pack);
      this.vignetteCleanup = this.layers.lighting.attachVignette(host);

      this.input = new InputRouter(canvas, this.camera, this.inputHandlers());
      const onWindowBlur = (): void => {
        this.windowFocused = false;
        this.clearHoverState();
        this.cancelAllDrags();
        this.lastPointer = null;
        this.setBuildPreview(null);
        this.markRenderDirty(false);
      };
      const onWindowFocus = (): void => {
        this.windowFocused = true;
        this.nextRenderDeadlineMs = null;
        this.markRenderDirty(true);
      };
      const onVisibilityChange = (): void => {
        this.documentHidden = typeof document !== "undefined" ? document.hidden : false;
        if (!this.documentHidden) {
          this.nextRenderDeadlineMs = null;
          this.markRenderDirty(true);
        }
      };
      const onCanvasActivity = (): void => {
        this.markRenderDirty(true);
      };
      let resizeRafId: number | null = null;
      const onWindowResize = (): void => {
        if (this.destroyed || resizeRafId !== null) return;
        resizeRafId = requestAnimationFrame(() => {
          resizeRafId = null;
          if (!this.destroyed) this.handleResize();
        });
      };
      window.addEventListener("blur", onWindowBlur);
      window.addEventListener("focus", onWindowFocus);
      window.addEventListener("resize", onWindowResize, { passive: true });
      document.addEventListener("visibilitychange", onVisibilityChange);
      const onTextInput = (): void => {
        this.lastTextInputMs = CampusEngine.monotonicNowMs();
      };
      document.addEventListener("input", onTextInput, { capture: true, passive: true });
      canvas.addEventListener("pointerdown", onCanvasActivity, { passive: true });
      canvas.addEventListener("wheel", onCanvasActivity, { passive: true });
      const resync = (): void => {
        if (!this.destroyed) this.applyScene();
      };
      this.cleanups.push(
        onDevicePrefChange("campus.maxSubagents", resync),
        onDevicePrefChange("campus.showIdleSubagents", resync),
        this.camera.attachKeyboard(window, () => this.status === "ready", () => this.markRenderDirty(true)),
        this.attachHotkeys(),
        this.attachDprWatcher(),
        () => window.removeEventListener("blur", onWindowBlur),
        () => window.removeEventListener("focus", onWindowFocus),
        () => {
          window.removeEventListener("resize", onWindowResize);
          if (resizeRafId !== null) {
            cancelAnimationFrame(resizeRafId);
            resizeRafId = null;
          }
        },
        () => document.removeEventListener("visibilitychange", onVisibilityChange),
        () => document.removeEventListener("input", onTextInput, { capture: true }),
        () => canvas.removeEventListener("pointerdown", onCanvasActivity),
        () => canvas.removeEventListener("wheel", onCanvasActivity),
      );
      this.resizeObserver = new ResizeObserver(() => this.handleResize());
      this.resizeObserver.observe(host);
      this.handleResize();

      this.layers.lighting.setMood(this.mood, true);
      this.layers.tileMap.setLightingMood(this.mood);
      this.layers.tileMap.setBuildMode(this.build.enabled);
      this.layers.characters.setIdlePausedForBuild(this.build.enabled, this.reduceMotion);
      this.layers.fx.setMentionTarget(this.mention);
      this.applyReduceMotion();
      this.applyScene();
      this.camera.resetView(true);
      renderer.setAnimationLoop(this.tick);
      if (this.contextLost) {
        // Lost while loading: stay parked until `webglcontextrestored` re-initialises the renderer.
        this.setStatus("context_lost");
      } else if (this.needsContextRestore) {
        // Context lost & restored while assets were still loading: complete recovery now that layers exist.
        void this.restoreAfterContextLoss(this.contextGen);
      } else {
        this.enterReadyState();
      }
      if (this.guildTheme !== bootTheme) {
        void this.applyThemeSwap(this.guildTheme, ++this.themeGen);
      }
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
    this.vignetteCleanup?.();
    this.vignetteCleanup = null;
    for (const cleanup of this.cleanups.splice(0)) cleanup();
    this.destroyLayers();
    this.disposeRenderer();
    this.layers = null;
    this.pack = null;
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
    for (const scene of Object.values(layers.passes)) scene.clear();
    this.layers = null;
  }

  /** Stop the frame loop, free GPU resources and release the WebGL context (browsers cap live contexts). */
  private disposeRenderer(): void {
    const renderer = this.renderer;
    if (!renderer) return;
    this.renderer = null;
    renderer.setAnimationLoop(null);
    renderer.dispose();
    renderer.forceContextLoss();
    renderer.domElement.remove();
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
    if (this.buildActionsTimer !== null) clearTimeout(this.buildActionsTimer);
    if (this.buildActionsSwitchTimer !== null) clearTimeout(this.buildActionsSwitchTimer);
    if (this.blockedTurnTimer !== null) clearTimeout(this.blockedTurnTimer);
    if (this.coinWakeTimer !== null) clearTimeout(this.coinWakeTimer);
    this.coinWakeTimer = null;
    this.cancelExternalDrag();
    this.input?.destroy();
    this.input = null;
    this.resizeObserver?.disconnect();
    this.resizeObserver = null;
    this.vignetteCleanup?.();
    this.vignetteCleanup = null;
    for (const cleanup of this.cleanups.splice(0)) cleanup();
    this.destroyLayers();
    this.disposeRenderer();
    this.layers = null;
    this.coinFx?.destroy();
    this.coinFx = null;
    this.arcadeScreens.destroy();
    this.outingDirector.clear();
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

  /** Enable or disable character dragging & dropping (false on view-only canvases like Pocket preview). */
  setCharacterDropEnabled(enabled: boolean): void {
    if (enabled === this.characterDropEnabled) return;
    this.characterDropEnabled = enabled;
    if (!enabled) this.cancelAllDrags();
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
      this.markRenderDirty();
      return;
    }
    this.applyScene();
  }

  setGuildTheme(theme: GuildTheme): void {
    if (theme === this.guildTheme) return;
    this.guildTheme = theme;
    const gen = ++this.themeGen;
    if (!this.layers || !this.pack) return;
    void this.applyThemeSwap(theme, gen);
  }

  setLightingMood(mood: LightingMood): void {
    this.mood = mood;
    this.layers?.lighting.setMood(mood, this.reduceMotion);
    const moodChanged = this.layers?.tileMap.setLightingMood(mood) ?? false;
    let rebuiltTheme = false;
    if (this.layers && this.pack) {
      const nextPalette = resolveCampusPalette();
      if (!palettesEqual(this.palette, nextPalette)) {
        this.rebuildThemedLayers(this.pack, nextPalette, () => this.loader.refreshPalette(nextPalette), false);
        rebuiltTheme = true;
      }
    }
    if (moodChanged || rebuiltTheme) this.staticPassesDirty = true;
    this.markRenderDirty(true);
  }

  setReduceMotion(reduce: boolean): void {
    this.reduceMotion = reduce;
    this.applyReduceMotion();
    if (!reduce && this.coinWakeTimer !== null) clearTimeout(this.coinWakeTimer);
    if (!reduce) {
      this.coinWakeTimer = null;
      this.coinWakeAtMs = null;
    }
    this.scheduleCoinWake();
    this.markRenderDirty(true);
  }

  setGraphicsQuality(quality: GraphicsQuality): void {
    if (this.graphicsQuality === quality) return;
    this.graphicsQuality = quality;
    this.handleResize();
    this.markRenderDirty(true);
  }

  get isOccluded(): boolean {
    return this.occluded;
  }

  /** Pause 3D rendering at 0 FPS when fully covered (e.g. Full-Screen Workbench) and wake in 1 frame on restore. */
  setOccluded(occluded: boolean): void {
    if (occluded === this.occluded) return;
    this.occluded = occluded;
    if (occluded) {
      this.clearHoverState();
      this.cancelAllDrags();
      this.lastFrameMs = null;
      this.nextRenderDeadlineMs = null;
      this.renderDirty = false;
      return;
    }
    this.nextRenderDeadlineMs = null;
    this.markRenderDirty(true);
  }

  setCampusPreferences(idleWanderingEnabled: boolean, showSpeechBubbles: boolean, showNameplates: "always" | "hover"): void {
    this.idleWanderingEnabled = idleWanderingEnabled;
    this.showSpeechBubbles = showSpeechBubbles;
    this.showNameplates = showNameplates;
    this.refreshOverlayItems();
    this.markRenderDirty();
  }

  setUnreadBySeat(unreadBySeat: Readonly<Record<SeatId, number>>): void {
    if (this.unreadBySeat === unreadBySeat) return;
    this.unreadBySeat = unreadBySeat;
    this.refreshOverlayItems();
    this.markRenderDirty();
  }

  private markRenderDirty(boostInteraction = false): void {
    this.renderDirty = true;
    if (boostInteraction) {
      this.interactionBoostUntilMs = Math.max(this.interactionBoostUntilMs, CampusEngine.monotonicNowMs() + 450);
    }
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
    // Leaving Build Mode or picking something up drops the quick actions, so they never come back stale.
    if (!state.enabled || state.draft) this.dismissBuildActions();
    if (!state.enabled) {
      this.localDraft = null;
      this.endBlockedTurn();
      this.cancelTileBrush();
      this.clearRugResizeDrag();
      this.setBuildRugHighlight(null);
    } else {
      this.clearHoverState();
      if (state.draft?.mode !== "tile" || state.draft.assetId !== this.tileBrushAssetId) {
        this.cancelTileBrush();
      }
      if (state.draft) {
        this.clearRugResizeDrag();
        this.setBuildRugHighlight(null);
      }
    }
    if (this.rugDraw && !this.isRugDraft()) {
      this.input?.cancel();
      this.rugDraw = null;
    }
    this.layers?.tileMap.setBuildMode(state.enabled);
    this.layers?.characters.setIdlePausedForBuild(state.enabled, this.reduceMotion);
    this.layers?.furniture.setMovingObject(this.activeDraft()?.movingObjectId ?? null);
    this.syncMovingPodVisual();
    this.refreshBuildPreview();
    this.refreshOverlayItems();
    this.markRenderDirty(true);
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
      this.seatHover.hasWork ||
      this.hoveredBellId !== null ||
      this.hoveredTipObjectId !== null;
    this.hoverSignature = "";
    this.setHoveredBell(null);
    this.setHoveredTip(null);
    this.layers?.furniture.setHover(null);
    this.clearPodHover();
    if (!this.buildActionsHovered && !this.buildActionsPinned) this.setBuildRugHighlight(null);
    this.clearSeatHover();
    // Hovered quick actions go too: a pan, blur or press elsewhere would leave them open with no pointer-leave.
    if (!this.buildActionsPinned) this.dismissBuildActions();
    const canvas = this.renderer?.domElement;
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
      const foreground = this.foregroundHit(local.x, local.y);
      if (foreground) {
        this.handleClick(foreground, local.x, local.y);
        return;
      }
    }
    this.clearHoverState();
    this.callbacks.onOpenProjectTalk?.(projectId);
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
      this.markRenderDirty(true);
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
    this.markRenderDirty(true);
  }

  launchPaperAirplane(fromSeatId: SeatId, toSeatId: SeatId): PaperAirplaneFlight | null {
    this.markRenderDirty(true);
    return this.layers?.fx.launch(fromSeatId, toSeatId, this.seatLocator) ?? null;
  }

  triggerCelebration(seatId: SeatId): void {
    this.markRenderDirty(true);
    this.layers?.characters.triggerCelebration(seatId);
  }

  // ── guild coin economy ────────────────────────────────────────────────────

  /** Mirror of the coin store: the Mint, the outings in progress, and the daemon clock skew. */
  setCoinState(
    mint: MintState | null,
    outings: readonly AgentOuting[],
    clockSkewMs: number,
    cancelledOutingIds: readonly string[],
  ): void {
    this.coinMint = mint;
    this.coinClockSkewMs = clockSkewMs;
    const outingsChanged = outings !== this.coinOutings;
    this.coinOutings = outings;
    const nowMs = Date.now();
    if (outingsChanged) {
      if (this.layers) {
        this.coinOutingsApplied = true;
        this.outingDirector.setOutings(outings, nowMs, clockSkewMs, this.layers.characters, this.reduceMotion);
      }
      if (this.arcadeScreens.setOutings(outings, nowMs, cancelledOutingIds)) this.refreshOverlayItems();
    }
    this.syncMintState(true);
    this.markRenderDirty();
  }

  /**
   * Under Reduce Motion the room renders only on demand, so the once-a-second Mint check never runs. Schedule one
   * overlay refresh at the next tray step (the 300-coin bubble included, from `pending` and `ratePerSec`) or when a
   * cancelled arcade note ends, instead of waking the render loop every second.
   */
  private scheduleCoinWake(): void {
    if (!this.reduceMotion || this.status !== "ready") return;
    const nowMs = Date.now();
    const mintMs = msUntilMintStep(this.coinMint, nowMs, this.coinClockSkewMs);
    const noteAt = this.arcadeScreens.nextNoteExpiryMs();
    const candidates = [mintMs === null ? null : nowMs + mintMs, noteAt].filter((at): at is number => at !== null);
    const wakeAt = candidates.length > 0 ? Math.min(...candidates) : null;
    if (wakeAt === this.coinWakeAtMs) return;
    if (this.coinWakeTimer !== null) clearTimeout(this.coinWakeTimer);
    this.coinWakeTimer = null;
    this.coinWakeAtMs = wakeAt;
    if (wakeAt === null) return;
    this.coinWakeTimer = setTimeout(() => {
      this.coinWakeTimer = null;
      this.coinWakeAtMs = null;
      if (this.status !== "ready") return;
      this.arcadeScreens.pruneExpiredNotes(Date.now());
      this.syncMintState(false);
    }, Math.max(16, wakeAt - nowMs + 20));
  }

  /** Play a treat on its agent (hearts, a snack break, sparkles with onlookers, or the room cheering). */
  playTreat({ seatId: treated, treat }: Pick<TreatRecord, "seatId" | "treat">): void {
    const characters = this.layers?.characters;
    if (!characters) return;
    const show = treatPerformance(treat);
    this.markRenderDirty(true);
    characters.playEmote(treated, show.emote);
    if (show.particles) {
      const head = characters.getSeatAnchor(treated)?.headTop;
      if (head) this.coinFx?.emitTreatParticles(head, show.particles, this.reduceMotion);
    }
    if (show.lookOverRadius > 0) {
      for (const seatId of characters.seatsNear(treated, show.lookOverRadius)) characters.glanceAt(seatId, treated);
    }
    if (show.roomCheers) {
      for (const seatId of characters.visibleLeadSeats()) if (seatId !== treated) characters.triggerCelebration(seatId);
    }
  }

  /** The DOM overlay mounted (or dropped) an arcade screen's canvas. */
  registerArcadeScreen(objectId: ObjectId, handle: ArcadeScreenHandle | null): void {
    this.arcadeScreens.register(objectId, handle);
    this.markRenderDirty();
  }

  /** Pointer over the Mint's coin bubble: show the Mint tip as well. */
  setMintBubbleHover(hovered: boolean): void {
    if (hovered === this.mintBubbleHovered) return;
    this.mintBubbleHovered = hovered;
    this.refreshOverlayItems();
    // The card's anchor is written on the next rendered frame, which Reduce Motion may not schedule.
    this.markRenderDirty();
  }

  /** Viewport (client) point of the Mint's tray, where collected coins fly from. */
  mintClientPoint(): { x: number; y: number } | null {
    const layers = this.layers;
    const canvas = this.renderer?.domElement;
    if (!layers || !canvas || !this.mintObjectId) return null;
    const rect = canvas.getBoundingClientRect();
    const tray = this.coinFx?.trayPoint ?? null;
    if (tray) {
      const p = this.camera.project(tray.x, tray.y, tray.z);
      if (p.inFront) return { x: rect.left + p.x, y: rect.top + p.y };
    }
    const top = layers.furniture.getObjectScreenTop(this.mintObjectId, (x, y, z) => this.camera.project(x, y, z));
    return top ? { x: rect.left + top.x, y: rect.top + top.y + 40 } : null;
  }

  /** Re-place the Mint effects after the room or the pack changed. */
  private syncMintFx(): void {
    const layers = this.layers;
    if (!layers || !this.pack) return;
    const mint = this.index.objects.find((obj) => obj.assetId === COIN_MINT_ASSET_ID) ?? null;
    this.mintObjectId = mint?.id ?? null;
    if (!this.coinFx) return;
    this.coinFx.setProjection(this.proj);
    this.coinFx.setMintFrame(mint ? layers.furniture.getArtFrame(mint.id) : null, this.pack.furniture.packId);
    this.syncMintState(true);
  }

  /** Tray stage, glow and bubble from the extrapolated Mint state (checked about once a second). */
  private syncMintState(force: boolean): void {
    const visual = mintVisualAt(this.coinMint, Date.now(), this.coinClockSkewMs);
    this.coinFx?.setMintState(visual.ratePerSec, visual.stage);
    const signature = `${visual.ratePerSec}|${visual.stage}|${visual.bubble}`;
    this.scheduleCoinWake();
    if (!force && signature === this.mintSignature) return;
    const bubbleChanged = this.mintSignature.split("|")[2] !== String(visual.bubble);
    this.mintSignature = signature;
    if (bubbleChanged) this.refreshOverlayItems();
    this.markRenderDirty();
  }

  /** Perform what an agent asked for: an emote, a walk, or the face and head bob of a spoken line. */
  performSeatAction(action: SeatCampusAction): void {
    const characters = this.layers?.characters;
    if (!characters) return;
    this.markRenderDirty(true);
    switch (action.kind) {
      case "emote":
        characters.playEmote(action.seatId, emoteFromName(action.emote));
        return;
      case "move": {
        const target = this.index ? resolveErrandTarget(action.target, action.seatId, this.index.seats, this.index.objects) : null;
        if (target?.kind === "objects" || target?.kind === "seat") {
          // Shared furniture may sit at the edge of another project's carpet: stand beside it, never on that carpet.
          const avoidCells = this.foreignCarpetCells(action.seatId);
          characters.requestErrand(action.seatId, avoidCells.size > 0 ? { ...target, avoidCells } : target);
        } else if (target) {
          characters.requestErrand(action.seatId, target);
        }
        return;
      }
      case "talk": {
        characters.talkFor(action.seatId, action.seconds);
        const emote = emoteForEmotion(action.emotion);
        if (emote) characters.playEmote(action.seatId, emote);
        return;
      }
    }
  }

  focusSeat(seatId: SeatId, rightInsetPx: number = this.rightInsetPx): boolean {
    const point = this.layers?.characters.getSeatGridPoint(seatId);
    if (!point) return false;
    this.clearHoverState();
    this.camera.focusGridPoint(point.gx, point.gz, rightInsetPx);
    this.markRenderDirty(true);
    return true;
  }

  /** Centre an iso world-px point (`gridToWorld` space, e.g. from the HUD minimap). */
  focusWorldPoint(wx: number, wy: number, rightInsetPx: number = this.rightInsetPx): void {
    if (this.status !== "ready") return;
    if (!Number.isFinite(wx) || !Number.isFinite(wy) || !Number.isFinite(rightInsetPx)) return;
    this.clearHoverState();
    this.camera.focusWorldPoint(wx, wy, rightInsetPx);
    this.markRenderDirty(true);
  }

  zoomBy(steps: number): void {
    this.clearHoverState();
    this.camera.zoomBy(steps);
    this.markRenderDirty(true);
  }

  resetCamera(): void {
    this.clearHoverState();
    this.camera.resetView(this.reduceMotion);
    this.markRenderDirty(true);
  }

  saveBookmark(id: string, label: string | null = null): CameraBookmark {
    return this.camera.saveBookmark(id, label);
  }

  goToBookmark(id: string): boolean {
    this.clearHoverState();
    const ok = this.camera.goToBookmark(id);
    if (ok) this.markRenderDirty(true);
    return ok;
  }

  listBookmarks(): CameraBookmark[] {
    return this.camera.listBookmarks();
  }

  getMinimapState(): MinimapState {
    const layers = this.layers;
    const markers: MinimapMarker[] = [];
    const rugs: MinimapRug[] = [];
    const coveredProjects = new Set<ProjectId>();

    for (const obj of this.index.objects) {
      if (obj.kind !== "rug_pod") continue;
      const bounds = rugBounds(obj);
      if (obj.projectId) coveredProjects.add(obj.projectId);
      rugs.push({
        id: obj.id,
        gx: bounds.minGx,
        gz: bounds.minGz,
        w: Math.max(1, bounds.maxGx - bounds.minGx),
        h: Math.max(1, bounds.maxGz - bounds.minGz),
        color: (obj.projectId && this.index.podsById.get(obj.projectId)?.accentColor) || "#c99342",
      });
    }

    for (const layout of this.podLayouts) {
      if (coveredProjects.has(layout.projectId)) continue;
      rugs.push({
        id: layout.projectId,
        gx: layout.rug.minGx,
        gz: layout.rug.minGz,
        w: Math.max(0.5, layout.rug.maxGx - layout.rug.minGx),
        h: Math.max(0.5, layout.rug.maxGz - layout.rug.minGz),
        color: this.index.podsById.get(layout.projectId)?.accentColor ?? "#c99342",
      });
    }

    for (const seat of this.index.seats) {
      const point = layers?.characters.getSeatGridPoint(seat.seatId);
      if (!point) continue;
      const pod = this.index.podsById.get(seat.projectId);
      const runtime = this.index.runtimesBySeat.get(seat.seatId);
      const hasPendingApproval = runtime?.pendingApprovals.some((approval) => approval.state === "pending") ?? false;
      const animState = seatAnimationState(this.index, seat.seatId);
      let statusTone: MinimapStatusTone = "idle";
      let pulsing = false;
      if (hasPendingApproval || animState === "awaiting_approval") {
        statusTone = "rose";
        pulsing = true;
      } else if (animState === "running_turn") {
        statusTone = "sky";
        pulsing = true;
      } else if (animState === "ready_hot") {
        statusTone = "mint";
      }
      markers.push({
        id: seat.seatId,
        kind: "seat",
        gx: point.gx,
        gz: point.gz,
        color: pod?.accentColor ?? "#c99342",
        selected: this.scene.selection.seatId === seat.seatId,
        statusTone,
        pulsing,
      });
    }

    for (const obj of this.index.objects) {
      if (obj.kind === "rug_pod") continue;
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
      viewportCorners: this.camera.viewportGridCorners(),
      zoom: this.camera.currentZoom,
      markers,
      rugs,
    };
  }

  /**
   * Canvas-local CSS px hit test: nearest character → opaque furniture sprite pixel → furniture
   * footprint → Project Carpet → floor tile.
   */
  hitTestScreen(sx: number, sy: number, touch = false): CampusHitResult | null {
    const layers = this.layers;
    if (!layers) return null;
    const hit = this.foregroundHit(sx, sy);
    if (hit) return hit;
    const ground = this.camera.screenToGround(sx, sy);
    const footprint = layers.furniture.hitTestFootprint(ground);
    if (footprint) return footprint;
    if (this.build.enabled && !this.activeDraft()) {
      const rugHandle = this.rugResizeHitAt(ground, touch);
      if (rugHandle) return rugHandle;
    }
    const podRug = layers.tileMap.hitTestPodRug(ground);
    if (podRug) return { kind: "pod_rug", projectId: podRug };
    const gx = Math.floor(ground.gx);
    const gz = Math.floor(ground.gz);
    return this.index.walkable.has(cellKey(gx, gz)) ? { kind: "tile", gx, gz } : null;
  }

  /** Unified orthographic ray + alpha coverage picking across leads, subagents, and furniture sorted by 3D depth. */
  private foregroundHit(sx: number, sy: number): CampusHitResult | null {
    const layers = this.layers;
    if (!layers) return null;
    const ray = this.camera.rayAt(sx, sy);
    const charHit = layers.characters.hitTestRayWithDepth(ray);
    const furnHit = layers.furniture.hitTestRayWithDepth(ray);
    if (charHit && furnHit) {
      return charHit.distance <= furnHit.distance ? charHit.hit : furnHit.hit;
    }
    return charHit?.hit ?? furnHit?.hit ?? null;
  }

  /**
   * True when an opaque foreground furniture or other character sprite sits strictly in front of the
   * owner's vertical camera-facing plane `x + z = ownerPlaneDepthSum` along the EXACT sampled ray at
   * `(sx, sy)` (zoom- and offset-invariant across all camera scales).
   */
  private isAnchorOccluded(sx: number, sy: number, ownerPlaneDepthSum: number, selfKey: string): boolean {
    const layers = this.layers;
    if (!layers) return false;
    const nowMs = CampusEngine.monotonicNowMs();
    const cacheKey = `${selfKey}|${Math.round(ownerPlaneDepthSum * 10)}|${Math.round(sx * 0.5)}|${Math.round(sy * 0.5)}`;
    const cached = this.occlusionCache.get(cacheKey);
    if (cached && cached.sceneRev === this.sceneRevision && nowMs - cached.atMs < 140) {
      return cached.occluded;
    }
    const ray = this.camera.rayAt(sx, sy);
    const denom = ray.ray.direction.x + ray.ray.direction.z;
    if (Math.abs(denom) < 1e-6) return false;
    const planeDist = (ownerPlaneDepthSum - (ray.ray.origin.x + ray.ray.origin.z)) / denom;
    if (!Number.isFinite(planeDist) || planeDist <= 0) return true;
    const threshold = planeDist - 0.05;
    const furnHit = layers.furniture.hitTestRayWithDepth(ray, { opaqueOnly: true });
    let occluded = Boolean(furnHit && furnHit.distance < threshold);
    if (!occluded) {
      const charHit = layers.characters.hitTestRayWithDepth(ray, selfKey, CUTOUT_ALPHA_TEST);
      occluded = Boolean(charHit && charHit.distance < threshold);
    }
    if (this.occlusionCache.size > 256) this.occlusionCache.clear();
    this.occlusionCache.set(cacheKey, { occluded, atMs: nowMs, sceneRev: this.sceneRevision });
    return occluded;
  }

  /** True when any campus seat drag, dock drag, build-mode object drag, or floor brush stroke is active. */
  private hasActiveDrag(): boolean {
    return (
      this.dragSource !== null ||
      this.externalDragCleanup !== null ||
      this.objectDragId !== null ||
      this.rugResizeDrag !== null ||
      this.tileBrushActive ||
      this.rugDraw !== null ||
      (this.layers?.characters.isDragging ?? false)
    );
  }

  /** Idempotently cancel every active pointer gesture (including armed Build presses & floor brush strokes) and dock drag. */
  private cancelAllDrags(): void {
    this.cancelExternalDrag();
    this.input?.cancel();
    this.resetTileBrushState(true);
    this.rugDraw = null;
    this.clearRugResizeDrag();
    if (this.dragCompat) this.endCharacterDrag();
  }

  /** Bound projector (canvas-local CSS px) shared with the layers' screen-space tests. */
  private readonly project = (x: number, y: number, z: number): ScreenPoint => this.camera.project(x, y, z);

  /** Begin a pointer-driven drag of a CrossPet from the bottom dock (isolated to the initiating pointer). */
  startExternalDrag(
    payload: ExternalDragPayload,
    clientX: number,
    clientY: number,
    pointerId?: number,
    onEnd?: () => void,
  ): void {
    const layers = this.layers;
    if (!layers || this.status !== "ready" || !this.characterDropEnabled || this.hasActiveDrag()) {
      onEnd?.();
      return;
    }
    this.clearHoverState();
    const local = this.clientToLocal(clientX, clientY);
    this.dragScreen = local;
    layers.characters.beginDockDrag(payload.family, this.dragPointFor(local));
    layers.characters.moveDrag(this.dragPointFor(local), 0);
    this.beginCharacterDrag({ kind: "dock", payload });
    this.updateDropPreview(local.x, local.y);
    const canvas = this.renderer?.domElement;
    if (pointerId !== undefined) {
      try {
        canvas?.setPointerCapture?.(pointerId);
      } catch {
        // Capture may be unavailable if the pointer was not down on the canvas element.
      }
    }
    const matches = (e: PointerEvent): boolean => pointerId === undefined || e.pointerId === pointerId;
    const move = (e: PointerEvent): void => {
      if (!matches(e)) return;
      this.updateExternalDrag(e.clientX, e.clientY);
    };
    const up = (e: PointerEvent): void => {
      if (!matches(e)) return;
      this.completeExternalDrag(e.clientX, e.clientY);
    };
    const cancel = (e: PointerEvent): void => {
      if (!matches(e)) return;
      this.cancelExternalDrag();
    };
    const onBlur = (): void => this.cancelExternalDrag();
    const onLostCapture = (e: PointerEvent): void => {
      if (!matches(e)) return;
      this.cancelExternalDrag();
    };
    window.addEventListener("pointermove", move);
    window.addEventListener("pointerup", up);
    window.addEventListener("pointercancel", cancel);
    window.addEventListener("blur", onBlur);
    canvas?.addEventListener("lostpointercapture", onLostCapture);
    this.externalDragCleanup = () => {
      if (pointerId !== undefined) {
        try {
          canvas?.releasePointerCapture?.(pointerId);
        } catch {
          // Ignore if already released.
        }
      }
      window.removeEventListener("pointermove", move);
      window.removeEventListener("pointerup", up);
      window.removeEventListener("pointercancel", cancel);
      window.removeEventListener("blur", onBlur);
      canvas?.removeEventListener("lostpointercapture", onLostCapture);
      onEnd?.();
    };
  }

  updateExternalDrag(clientX: number, clientY: number): void {
    if (this.status !== "ready") return;
    const local = this.clientToLocal(clientX, clientY);
    this.dragScreen = local;
    this.layers?.characters.moveDrag(this.dragPointFor(local), 0);
    this.updateDropPreview(local.x, local.y);
  }

  completeExternalDrag(clientX: number, clientY: number): void {
    const source = this.dragSource;
    const inside = this.status === "ready" && this.characterDropEnabled && this.isInsideCanvas(clientX, clientY);
    const local = this.clientToLocal(clientX, clientY);
    const seatId = source?.kind === "dock" ? source.payload.seatId ?? null : null;
    if (inside) {
      this.layers?.characters.moveDrag(this.dragPointFor(local), 0);
    }
    const freshCompat = inside ? this.computeCompatibility(seatId ? this.index.seatsById.get(seatId) ?? null : null) : null;
    const release = inside
      ? (() => {
          const held = this.layers?.characters.dragPoint;
          return held ? { gx: held.x, gz: held.z } : this.camera.screenToGround(local.x, local.y);
        })()
      : this.camera.screenToGround(local.x, local.y);
    const target = inside ? this.dropTargetAt(local.x, local.y, freshCompat) : ({ kind: "none" } as const);
    const cleanup = this.externalDragCleanup;
    this.externalDragCleanup = null;
    cleanup?.();
    this.dragScreen = null;
    this.layers?.characters.endDrag(null, this.reduceMotion);
    this.endCharacterDrag();
    if (inside && source?.kind === "dock") {
      const landing = seatId ? this.applyDropHome(seatId, target, release) : this.landingFor(target, release, null);
      this.finishDrop(source, this.landedTarget(target, landing));
    }
  }

  cancelExternalDrag(): void {
    const cleanup = this.externalDragCleanup;
    if (!cleanup) return;
    this.externalDragCleanup = null;
    cleanup();
    this.dragScreen = null;
    this.layers?.characters.endDrag(null, this.reduceMotion);
    this.endCharacterDrag();
  }

  /**
   * Dev-only switch (always forced `false` in production builds): when enabled, releasing a dragged
   * character plays a walk animation from their previous position to the drop target.
   */
  setWalkOnDrop(enabled: boolean): void {
    this.walkOnDrop = DEV_TOOLS_ENABLED && enabled;
  }

  /** Restore a seat to its snapshot home (e.g. after cancelling the cross-pod confirmation modal). */
  restoreSeatHome(seatId: SeatId): void {
    this.layers?.characters.restoreSeatHome(seatId, this.walkOnDrop);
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
      case "seat_action":
        this.performSeatAction(command.action);
        return;
      case "set_mention_target":
        this.setMentionTarget(command.target);
        return;
    }
  }

  // ── construction ──────────────────────────────────────────────────────────

  private buildLayers(pack: LoadedAssetPack): EngineLayers {
    const { furniture, rigs, artScale } = pack;
    const proj = this.proj;
    const palette = this.palette;
    const shadow = this.shadowSpec(furniture);
    const passes: RenderPasses = { backdrop: new Scene(), walls: new Scene(), decals: new Scene(), world: new Scene() };
    for (const [name, scene] of Object.entries(passes)) {
      scene.name = `campus:${name}`;
      scene.matrixWorldAutoUpdate = false;
    }
    const tileMap = new TileMapLayer({ loader: this.loader, furniture, palette, proj, theme: this.guildTheme });
    const furnitureLayer = new FurnitureLayer({ loader: this.loader, furniture, proj, artScale, palette, shadow });
    const characters = new CharacterLayer({ loader: this.loader, rigs, proj, palette, shadow });
    const ghost = new BuildGhost({ loader: this.loader, furniture, palette, proj, artScale });
    const fx = new PaperAirplaneFx(palette, {
      glow: this.loader.utilityTexture("glow"),
      dash: this.loader.utilityTexture("dash"),
      sparkle: this.loader.utilityTexture("sparkle"),
    });
    const lighting = new LightingRig(this.loader.utilityTexture("glow"), this.guildTheme, this.hasStencil());
    passes.backdrop.add(tileMap.floorRoot);
    passes.walls.add(tileMap.wallRoot);
    passes.decals.add(furnitureLayer.decalRoot, characters.groundRoot, fx.groundRoot);
    passes.world.add(furnitureLayer.root, characters.root, fx.root, lighting.root, ghost.groundRoot, ghost.root);
    this.coinFx ??= new CoinCampusFx(this.loader.utilityTexture("sparkle"), this.loader.utilityTexture("glow"));
    passes.world.add(this.coinFx.root);
    return { passes, tileMap, furniture: furnitureLayer, characters, ghost, fx, lighting };
  }

  private shadowSpec(furniture: FurnitureManifest): { color: number; alpha: number; enabled: boolean } {
    const spec = furniture.projection.proceduralShadow;
    return { color: parseHexColor(spec.color) ?? DEFAULT_CONTACT_SHADOW.color, alpha: spec.alpha, enabled: spec.enabled };
  }

  private async applyThemeSwap(theme: GuildTheme, gen: number): Promise<void> {
    const initialPalette = resolveCampusPalette();
    try {
      const prepared = await this.loader.prepareThemeSwap(theme, initialPalette);
      if (this.destroyed || gen !== this.themeGen || !this.layers) {
        prepared.discard();
        return;
      }
      // Resolve live CSS palette at commit time so any mood change during async pack loading is preserved.
      const commitPalette = resolveCampusPalette();
      this.rebuildThemedLayers(prepared.pack, commitPalette, () => prepared.commit(commitPalette), true);
    } catch (error) {
      if (isLoaderDestroyedError(error) || this.destroyed) return;
      console.warn(`[campus] failed to switch theme pack to ${theme}`, error);
    }
  }

  /**
   * Swap room / walls / furniture / ghost / FX (and optionally lighting) layers for a new theme or mood
   * palette while keeping camera position, character positions, animations, and selection intact.
   * Old layers are destroyed before `beforeRebuild` commits the staged textures (which disposes the
   * superseded theme's GPU textures), so no live mesh ever references a disposed texture.
   */
  private rebuildThemedLayers(
    pack: LoadedAssetPack,
    nextPalette: CampusPalette,
    beforeRebuild: () => void,
    rebuildLighting: boolean,
  ): void {
    const layers = this.layers;
    if (!layers) return;
    layers.tileMap.destroy();
    layers.furniture.destroy();
    layers.ghost.destroy();
    layers.fx.destroy();
    let lighting = layers.lighting;
    if (rebuildLighting) {
      this.vignetteCleanup?.();
      this.vignetteCleanup = null;
      lighting.destroy();
    }

    beforeRebuild();
    Object.assign(this.palette, nextPalette);
    this.pack = pack;

    const { furniture, artScale } = pack;
    const shadow = this.shadowSpec(furniture);
    layers.characters.refreshShadow(shadow);
    const tileMap = new TileMapLayer({ loader: this.loader, furniture, palette: this.palette, proj: this.proj, theme: this.guildTheme });
    const furnitureLayer = new FurnitureLayer({ loader: this.loader, furniture, proj: this.proj, artScale, palette: this.palette, shadow });
    const ghost = new BuildGhost({ loader: this.loader, furniture, palette: this.palette, proj: this.proj, artScale });
    const fx = new PaperAirplaneFx(this.palette, {
      glow: this.loader.utilityTexture("glow"),
      dash: this.loader.utilityTexture("dash"),
      sparkle: this.loader.utilityTexture("sparkle"),
    });
    const { passes } = layers;
    if (rebuildLighting) {
      lighting = new LightingRig(this.loader.utilityTexture("glow"), this.guildTheme, this.hasStencil());
      if (this.host) this.vignetteCleanup = lighting.attachVignette(this.host);
      lighting.setMood(this.mood, true);
    }
    passes.backdrop.add(tileMap.floorRoot);
    passes.walls.add(tileMap.wallRoot);
    passes.decals.add(furnitureLayer.decalRoot, fx.groundRoot);
    passes.world.add(furnitureLayer.root, fx.root, lighting.root, ghost.groundRoot, ghost.root);
    this.layers = { ...layers, tileMap, furniture: furnitureLayer, ghost, fx, lighting };

    tileMap.setLightingMood(this.mood);
    tileMap.setBuildMode(this.build.enabled);
    tileMap.setHoveredPod(this.hoveredPodId);
    tileMap.setMovingPod(this.activeMovingPodId());
    tileMap.setBuildRugHandleTarget(this.buildRugTarget);
    fx.setMentionTarget(this.mention);
    this.applyReduceMotion();

    tileMap.setTiles(this.index.tiles, this.index.bounds);
    tileMap.setWalls(this.index.snapshot?.walls);
    if (this.tileBrushStroke.size > 0) tileMap.setPreviewTiles(this.tileBrushStroke);
    furnitureLayer.setFocusObjects(this.interactiveObjectIds());
    furnitureLayer.setObjects(this.index.objects);
    this.syncMintFx();
    tileMap.setPods(this.podLayouts, (id) => furnitureLayer.getObjectCenter(id));
    furnitureLayer.setSelectedObject(this.scene.selection.objectId);
    furnitureLayer.setMovingObject(this.activeDraft()?.movingObjectId ?? null);
    if (this.dragCompat) furnitureLayer.setDragCompatibility(this.dragCompat);
    lighting.setGlowPoints(furnitureLayer.glowPoints());
    this.staticPassesDirty = true;
    this.applyViewportCulling(this.layers);
    this.refreshBuildPreview();
    this.markRenderDirty(true);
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
    this.sceneRevision += 1;
    this.occlusionCache.clear();
    this.markRenderDirty(false);
    const { furniture } = pack;
    this.index = indexScene(this.scene.snapshot, furniture);
    if (this.buildActionsObjectId !== null && !this.index.objectsById.has(this.buildActionsObjectId)) this.dismissBuildActions();
    this.podLayouts = computePodLayouts(this.index, furniture);

    const tilesChanged = layers.tileMap.setTiles(this.index.tiles, this.index.bounds);
    const wallsChanged = layers.tileMap.setWalls(this.index.snapshot?.walls);
    layers.furniture.setFocusObjects(this.interactiveObjectIds());
    layers.furniture.setObjects(this.index.objects);
    this.applyViewportCulling(layers);
    const podsChanged = layers.tileMap.setPods(this.podLayouts, (id) => layers.furniture.getObjectCenter(id));
    if (tilesChanged || wallsChanged || podsChanged) this.staticPassesDirty = true;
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
    const blockedForIdle = this.furnitureOccupancy(furniture, null);
    const blockedKeys = new Set(blockedForIdle.keys());
    layers.characters.setIdleWorld({
      walkable: this.index.walkable,
      blocked: blockedKeys,
      spots: collectIdleDecorSpots(this.index.objects, furniture, this.index.walkable, blockedKeys),
      errandSpots: collectErrandSpots(this.index.objects, furniture, this.index.walkable, blockedKeys),
    });
    layers.characters.sync(this.index, homes, this.walkOnDrop);
    this.syncMintFx();
    if (!this.coinOutingsApplied) {
      this.coinOutingsApplied = true;
      this.outingDirector.setOutings(this.coinOutings, Date.now(), this.coinClockSkewMs, layers.characters, this.reduceMotion);
    }
    // P2-2: If the snapshot removed the seat currently being dragged, cancel the full gesture cleanly.
    if (this.dragSource?.kind === "campus" && (!this.index.seatsById.has(this.dragSource.seatId) || !layers.characters.isDragging)) {
      this.input?.cancel();
      this.dragScreen = null;
      this.endCharacterDrag();
    } else if (this.dragSource?.kind === "dock" && this.dragSource.payload.seatId && !this.index.seatsById.has(this.dragSource.payload.seatId)) {
      this.cancelExternalDrag();
    }
    layers.characters.setSelection(this.scene.selection.seatId, this.scene.selection.subagent);
    layers.furniture.setSelectedObject(this.scene.selection.objectId);
    if (this.dragSource !== null || this.dragCompat !== null) {
      const draggedSeatId = characterDragSeatId(this.dragSource);
      const draggedSeat = draggedSeatId ? this.index.seatsById.get(draggedSeatId) ?? null : null;
      this.dragCompat = this.computeCompatibility(draggedSeat);
      layers.furniture.setDragCompatibility(this.dragCompat);
      if (this.dragScreen && layers.characters.isDragging) {
        this.updateDropPreview(this.dragScreen.x, this.dragScreen.y);
      }
    }
    this.camera.setGridBounds(this.index.bounds);
    if (this.hoveredPodId !== null && !this.podLayouts.some((pod) => pod.projectId === this.hoveredPodId)) this.clearPodHover();
    if (this.hoveredSeatId !== null && !this.index.seatsById.has(this.hoveredSeatId)) this.clearSeatHover();
    this.syncMovingPodVisual();
    this.syncBuildRugHighlightFromActiveTarget();
    this.refreshOverlayItems();
    this.refreshBuildPreview();
    this.minimapDirty = true;
  }

  private refreshOverlayItems(): void {
    const selection = this.scene.selection;
    const items = buildOverlayItems(
      this.index,
      this.scene,
      this.layers?.fx.mentionTarget ?? null,
      this.hoveredPodId,
      this.hoveredSeatId,
      this.unreadBySeat,
      { max: getDevicePref("campus.maxSubagents"), showIdle: getDevicePref("campus.showIdleSubagents") },
    );
    const bellTag = this.bellTagItem();
    if (bellTag) items.push(bellTag);
    const tipObject = this.hoveredTipObjectId ? this.index.objectsById.get(this.hoveredTipObjectId) : undefined;
    const tipAction = furnitureActionFor(tipObject?.assetId);
    const mintId = this.mintObjectId;
    if (tipObject?.assetId === "prop_arcade") items.push({ key: `arcade-tip:${tipObject.id}`, kind: "arcade_tip", objectId: tipObject.id });
    else if (tipObject && tipAction) items.push({ key: `furniture-tip:${tipObject.id}`, kind: "furniture_tip", objectId: tipObject.id, action: tipAction });
    if (mintId && !this.build.enabled) {
      if (mintVisualAt(this.coinMint, Date.now(), this.coinClockSkewMs).bubble) items.push({ key: `coin-bubble:${mintId}`, kind: "coin_bubble", objectId: mintId });
      if (this.mintBubbleHovered || tipObject?.id === mintId) {
        const seats = this.index.seats.map((seat) => ({ seatId: seat.seatId, displayName: seat.displayName, family: seatVisualFamily(seat) }));
        items.push({ key: `mint-tip:${mintId}`, kind: "mint_tip", objectId: mintId, seats });
      }
    }
    for (const screen of this.arcadeScreens.items()) {
      if (!this.index.objectsById.has(screen.objectId)) continue;
      items.push({ key: `arcade-screen:${screen.objectId}`, kind: "arcade_screen", objectId: screen.objectId, cancelled: screen.cancelled });
    }
    const actionsFor =
      this.build.enabled && !this.activeDraft() && !this.rugResizeDrag
        ? this.index.objectsById.get(this.buildActionsObjectId ?? "")
        : undefined;
    if (actionsFor) {
      items.push({
        key: `build-actions:${actionsFor.id}`,
        kind: "build_actions",
        objectId: actionsFor.id,
        sendsToStorage: isLastProjectAnchor(this.index.objects, actionsFor),
        canRemove: actionsFor.assetId !== COIN_MINT_ASSET_ID,
        ...(actionsFor.kind === "rug_pod" ? { isCarpet: true } : {}),
      });
    }
    this.overlay.setItems(items.filter((item) => {
      if (item.kind === "bubble") return this.showSpeechBubbles;
      if (item.kind !== "nameplate" || this.showNameplates === "always") return true;
      return item.hovered || item.seatId === selection.seatId || item.seatId === selection.subagent?.parentSeatId;
    }));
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
    const viewportHeight = this.camera.viewportHeight;
    const { rects: obstacles, hasModalScrim } = this.readHudObstacles();
    if (hasModalScrim) return 0;
    let topSafe = 56;
    let bottomSafe = viewportHeight - 88;
    for (const box of obstacles) {
      if (box.y1 >= viewportHeight - 24 && box.y0 > 24) {
        bottomSafe = Math.min(bottomSafe, Math.floor(box.y0 - 4));
      } else if (box.y0 <= 24 && box.y1 < viewportHeight * 0.45) {
        topSafe = Math.max(topSafe, Math.ceil(box.y1 + 4));
      }
    }
    return Math.max(0, Math.min(viewportHeight - NAMEPLATE_GUTTER_PX, bottomSafe) - topSafe);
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
    if (this.layers?.tileMap.setHoveredPod(projectId)) {
      this.staticPassesDirty = true;
      this.markRenderDirty();
    }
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
      const tagGrid = this.camera.screenToGround(tagCx, tagCy);
      const nearGx = Math.max(rug.minGx, Math.min(rug.maxGx, tagGrid.gx));
      const nearGz = Math.max(rug.minGz, Math.min(rug.maxGz, tagGrid.gz));
      const near = this.camera.project(nearGx, 0, nearGz);
      origin = { x: near.x, y: near.y };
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
    // Use measured height once ResizeObserver reports at this width (+/- 4px tolerance); fall back to 156px on first frame so hover never stalls invisible.
    const measuredAtWidth =
      this.projectTagMeasuredFor !== null &&
      this.projectTagMeasuredFor.projectId === projectId &&
      Math.abs(this.projectTagMeasuredFor.width - maxTagW) <= 4;
    const tagW = maxTagW;
    const tagH = measuredAtWidth && this.projectTagSize.height > 0 ? this.projectTagSize.height : 156;
    const halfW = tagW / 2;
    if (tagH + PROJECT_TAG_GUTTER_PX * 2 > viewport.height) {
      hideTag(maxTagW);
      return;
    }
    const midGx = (rug.minGx + rug.maxGx) / 2;
    const midGz = (rug.minGz + rug.maxGz) / 2;
    const aboveDy = -(PROJECT_TAG_GAP_PX + tagH);
    const sideCenterDy = -Math.round(tagH / 2);
    const at = (gx: number, gz: number): GridPoint => ({ gx, gz });
    // Floor anchors around the carpet (projected through the live 3D camera each frame).
    const candidates: Array<{ world: GridPoint; dx?: number; dy: number }> = [
      // 1. Default diamond corners (preferred whenever unobstructed).
      { world: at(rug.maxGx, rug.maxGz), dy: PROJECT_TAG_GAP_PX },
      { world: at(rug.minGx, rug.minGz), dy: aboveDy },
      { world: at(rug.minGx, rug.maxGz), dx: -Math.round(halfW * 0.4), dy: PROJECT_TAG_GAP_PX },
      { world: at(rug.maxGx, rug.minGz), dx: Math.round(halfW * 0.4), dy: PROJECT_TAG_GAP_PX },
      // 2. Perimeter edge midpoints & side aisles (keeps multi-line dossier cards beside busy rugs).
      { world: at(midGx, rug.maxGz), dx: -Math.round(halfW * 0.45), dy: PROJECT_TAG_GAP_PX + 8 },
      { world: at(rug.maxGx, midGz), dx: Math.round(halfW * 0.45), dy: PROJECT_TAG_GAP_PX + 8 },
      { world: at(rug.maxGx, midGz), dx: Math.round(halfW + 10), dy: sideCenterDy },
      { world: at(rug.minGx, midGz), dx: -Math.round(halfW + 10), dy: sideCenterDy },
      { world: at(rug.maxGx, rug.minGz), dx: Math.round(halfW + 8), dy: sideCenterDy },
      { world: at(rug.minGx, rug.maxGz), dx: -Math.round(halfW + 8), dy: sideCenterDy },
      { world: at(rug.maxGx, rug.maxGz), dx: Math.round(halfW * 0.85), dy: PROJECT_TAG_GAP_PX + 6 },
      { world: at(rug.minGx, rug.maxGz), dx: -Math.round(halfW * 0.85), dy: PROJECT_TAG_GAP_PX + 6 },
      { world: at(rug.maxGx, rug.minGz), dx: Math.round(halfW * 0.85), dy: PROJECT_TAG_GAP_PX + 6 },
      // 3. Outward open-terrace & wall-top aprons for larger cards when inner perimeter is busy.
      { world: at(rug.minGx, midGz), dx: -Math.round(halfW * 0.7), dy: aboveDy - 8 },
      { world: at(midGx, rug.minGz), dx: Math.round(halfW * 0.7), dy: aboveDy - 8 },
      { world: at(rug.maxGx + 0.6, rug.maxGz + 0.6), dy: PROJECT_TAG_GAP_PX },
      { world: at(rug.maxGx + 0.75, midGz), dx: Math.round(halfW * 0.9), dy: sideCenterDy },
      { world: at(rug.minGx - 0.75, midGz), dx: -Math.round(halfW * 0.9), dy: sideCenterDy },
      { world: at(midGx, rug.maxGz + 0.6), dx: -Math.round(halfW * 0.75), dy: PROJECT_TAG_GAP_PX + 8 },
      { world: at(rug.maxGx, midGz), dx: Math.round(halfW * 0.85), dy: PROJECT_TAG_GAP_PX + 28 },
      { world: at(rug.maxGx, rug.maxGz), dy: PROJECT_TAG_GAP_PX + 32 },
      { world: at(rug.minGx, rug.minGz), dy: aboveDy - 24 },
    ];
    const minCenterX = halfW + PROJECT_TAG_GUTTER_PX;
    const maxCenterX = Math.max(minCenterX, visibleWidth - halfW - PROJECT_TAG_GUTTER_PX);
    const fitsViewport = (sx: number, sy: number): boolean =>
      sx - halfW >= PROJECT_TAG_GUTTER_PX &&
      sx + halfW <= visibleWidth - PROJECT_TAG_GUTTER_PX &&
      sy >= PROJECT_TAG_GUTTER_PX &&
      sy + tagH <= viewport.height - PROJECT_TAG_GUTTER_PX;
    const hudOccluded = (sx: number, sy: number): boolean => {
      const x0 = sx - halfW;
      const x1 = sx + halfW;
      const y0 = sy;
      const y1 = sy + tagH;
      for (const box of obstacles) {
        if (x1 >= box.x0 && x0 <= box.x1 && y1 >= box.y0 && y0 <= box.y1) return true;
      }
      return false;
    };
    const occluded = (sx: number, sy: number): boolean => {
      if (hudOccluded(sx, sy)) return true;
      const x0 = sx - halfW;
      const x1 = sx + halfW;
      const y0 = sy;
      const y1 = sy + tagH;
      // Screen-space overlap against the projected silhouettes of character billboards and 3D furniture.
      return (
        layers.characters.intersectsScreenRect(x0, y0, x1, y1, this.project) ||
        layers.furniture.intersectsScreenRect(x0, y0, x1, y1, this.project)
      );
    };
    const resolveCandidate = (candidate: { world: GridPoint; dx?: number; dy: number }, clampX: boolean, clampY = false): { x: number; y: number } => {
      const p = this.camera.project(candidate.world.gx, ROOM_HEIGHTS.decal, candidate.world.gz);
      const rawX = Math.round(p.x) + (candidate.dx ?? 0);
      const rawY = Math.round(p.y) + candidate.dy;
      const minY = PROJECT_TAG_GUTTER_PX;
      const maxY = Math.max(minY, viewport.height - tagH - PROJECT_TAG_GUTTER_PX);
      return {
        x: clampX ? Math.min(maxCenterX, Math.max(minCenterX, rawX)) : rawX,
        y: clampY ? Math.min(maxY, Math.max(minY, rawY)) : rawY,
      };
    };
    const commit = (idx: number, x: number, y: number): void => {
      this.hoveredTagCandidateIdx = idx;
      this.activeProjectTagRect = { x0: x - halfW, y0: y, x1: x + halfW, y1: y + tagH };
      this.writeAnchor(key, x, y, true, 0, Math.round(maxTagW), 0);
      this.revalidatePodCorridor();
    };
    // Keep the active candidate sticky for this hovered pod while it stays unobstructed (prevents bob-driven flicker).
    if (this.hoveredTagCandidateIdx !== null && this.hoveredTagCandidateIdx < candidates.length * 2) {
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
    // Pass 3 (guaranteed HUD-safe fallback): dense rooms always have furniture near carpets, so allow
    // hovering the card above sprites (just like agent hover cards) while still clearing HUD chrome.
    for (let idx = 0; idx < candidates.length; idx += 1) {
      const candidate = candidates[idx];
      if (!candidate) continue;
      const { x, y } = resolveCandidate(candidate, true, true);
      if (!hudOccluded(x, y)) {
        commit(candidates.length * 2 + idx, x, y);
        return;
      }
    }
    const preferred = resolveCandidate({ world: at(midGx, rug.maxGz), dy: PROJECT_TAG_GAP_PX }, true, true);
    const fallback = fitProjectTagBetweenHud(
      preferred,
      { minCenterX, maxCenterX, halfWidth: halfW },
      { top: PROJECT_TAG_GUTTER_PX, bottom: viewport.height - PROJECT_TAG_GUTTER_PX, height: tagH },
      obstacles,
    );
    if (fallback) commit(candidates.length * 3, fallback.x, fallback.y);
    else hideTag(maxTagW);
  }

  private applyReduceMotion(): void {
    const layers = this.layers;
    if (!layers) return;
    layers.tileMap.setReduceMotion(this.reduceMotion);
    layers.furniture.setReduceMotion(this.reduceMotion);
  }

  // ── frame ─────────────────────────────────────────────────────────────────

  private readonly tick = (timeMs: number): void => {
    const layers = this.layers;
    const renderer = this.renderer;
    if (!layers || !renderer || this.status !== "ready") return;
    if (this.documentHidden || this.occluded) {
      this.lastFrameMs = null;
      return;
    }
    const nowMonoMs = CampusEngine.monotonicNowMs();
    const handling = this.camera.hasActiveInput() || this.input?.hasActiveGesture() || this.hasActiveDrag();
    const activeInteraction =
      handling ||
      this.build.enabled ||
      this.podHover.hasWork ||
      this.seatHover.hasWork ||
      layers.fx.hasActiveFx() ||
      nowMonoMs < this.interactionBoostUntilMs;
    const targetFps = targetFpsFor({
      quality: this.graphicsQuality,
      documentHidden: this.documentHidden,
      occluded: this.occluded,
      windowFocused: this.windowFocused,
      reduceMotion: this.reduceMotion,
      activeInteraction,
      characterMotion: layers.characters.hasActiveMotion(),
      touchDevice: this.touchDevice,
      typing: this.touchDevice && !handling && nowMonoMs - this.lastTextInputMs < TYPING_PAUSE_MS,
      fpsCap: fpsCapOf(getDevicePref("graphics.fpsCap")),
      stopInBackground: getDevicePref("graphics.background") === "stop",
    });
    if (targetFps !== this.renderTargetFps) {
      this.renderTargetFps = targetFps;
      this.nextRenderDeadlineMs = null;
    }
    if (!shouldRenderFrame(timeMs, this.nextRenderDeadlineMs, targetFps, this.renderDirty)) {
      if (targetFps === 0) this.lastFrameMs = null;
      return;
    }
    const last = this.lastFrameMs;
    this.lastFrameMs = timeMs;
    this.nextRenderDeadlineMs = advanceFrameDeadline(timeMs, this.nextRenderDeadlineMs, targetFps);
    this.renderDirty = false;
    const initialDt = 1 / (targetFps || 60);
    const { elapsed, count, dt } = simulationSteps(last === null ? initialDt : (timeMs - last) / 1000);
    let cameraMoved = false;
    for (let step = 0; step < count; step += 1) {
      if (this.camera.update(dt, this.reduceMotion)) cameraMoved = true;
    }
    const visibleBounds = cameraMoved ? this.camera.visibleGridBounds(3.5) : null;
    if (cameraMoved) {
      this.cameraDirty = true;
      this.occlusionCache.clear();
      // Clear stale hover whenever wheel, pinch, drag pan, fling, orbit, or keyboard pan moves the camera.
      this.clearHoverState();
      // A held character stays under a stationary pointer while the camera moves.
      if (this.dragScreen && layers.characters.isDragging) {
        layers.characters.moveDrag(this.dragPointFor(this.dragScreen), 0);
        this.updateDropPreview(this.dragScreen.x, this.dragScreen.y);
      }
    }
    let charactersMoved = false;
    for (let step = 0; step < count; step += 1) {
      layers.lighting.update(dt, this.reduceMotion);
      layers.tileMap.update(dt);
      layers.furniture.update(dt);
      layers.ghost.update(dt, this.reduceMotion);
      layers.characters.update({
        idleWanderingEnabled: this.idleWanderingEnabled,
        dt,
        reduceMotion: this.reduceMotion,
        project: this.project,
        viewport: { width: this.camera.viewportWidth, height: this.camera.viewportHeight },
        sampleLight: (pos, out) => layers.lighting.sampleCharacterLight(pos, out),
      });
      layers.fx.update(dt, {
        reduceMotion: this.reduceMotion,
        locate: this.seatLocator,
        screenToWorld: (x, y) => {
          const g = this.camera.screenToGround(x, y, SCREEN_TETHER_HEIGHT);
          return { x: g.gx, y: SCREEN_TETHER_HEIGHT, z: g.gz };
        },
      });
      this.coinFx?.update(dt, this.reduceMotion);
      if (layers.characters.movedLastFrame) charactersMoved = true;
      for (const arrivedSeatId of layers.characters.takeArrivedErrands()) {
        const handed = this.outingDirector.onArrived(arrivedSeatId, layers.characters);
        if (handed) this.playTreat(handed);
        this.callbacks.onSeatErrandArrived?.(arrivedSeatId);
      }
    }
    this.refreshFloorPreview(layers);
    if (visibleBounds) {
      this.applyViewportCulling(layers, visibleBounds);
    } else if (charactersMoved) {
      layers.characters.cullToBounds(this.camera.visibleGridBounds(3.5));
    }
    // Sprite anchors, hit tests and overlay projection share these world matrices.
    this.updateWorldMatrices(layers);
    // Revalidate stationary rig hover if a character moved out from under the pointer.
    if (charactersMoved && this.rigHoverSeatId !== null && this.lastPointer !== null) {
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
    this.tickCoins(elapsed, last === null ? null : timeMs - last, targetFps);
    this.renderPasses(renderer, layers.passes);

    this.cameraNotifyTimer += elapsed;
    if (this.cameraDirty && this.cameraNotifyTimer >= CAMERA_NOTIFY_INTERVAL_S) {
      this.cameraDirty = false;
      this.minimapDirty = true;
      this.cameraNotifyTimer = 0;
      this.callbacks.onCameraChange?.(this.camera.viewState);
    }
    if (charactersMoved) this.minimapDirty = true;
    this.minimapTimer += elapsed;
    if (this.minimapDirty && this.minimapListeners.size > 0 && this.minimapTimer >= MINIMAP_NOTIFY_INTERVAL_S) {
      this.minimapDirty = false;
      this.minimapTimer = 0;
      for (const listener of this.minimapListeners) listener();
    }
  };

  /** Coin economy per frame: Mint stage and bubble (about once a second), outings, arcade screens. */
  private tickCoins(elapsedS: number, frameMs: number | null, targetFps: number): void {
    const layers = this.layers;
    if (!layers) return;
    // Missing a rate above 60 is not lag.
    if (frameMs !== null) this.frameLag.sample(frameMs, Math.min(targetFps, 60));
    this.mintCheckTimer += elapsedS;
    if (this.mintCheckTimer >= 1) {
      this.mintCheckTimer = 0;
      if (this.coinMint) this.syncMintState(false);
    }
    const nowMs = Date.now();
    const runtime = arcadeRuntimeNow();
    this.outingDirector.update(nowMs, this.coinClockSkewMs, layers.characters, runtime, this.reduceMotion);
    if (!this.arcadeScreens.hasScreens) return;
    const cx = this.camera.viewportWidth / 2;
    const cy = this.camera.viewportHeight / 2;
    this.arcadeScreens.tick({
      nowMs,
      clockSkewMs: this.coinClockSkewMs,
      game: arcadeGameForTheme(this.guildTheme),
      quality: this.graphicsQuality,
      zoom: this.camera.viewState.zoom,
      reduceMotion: this.reduceMotion,
      lagging: this.frameLag.isLagging,
      hidden: this.documentHidden || this.occluded || this.readHudObstacles().hasModalScrim,
      anchorOf: (objectId) => {
        const anchor = this.overlayFrame.get(`arcade-screen:${objectId}`);
        if (!anchor?.visible) return { visible: false, centerDistSq: Infinity };
        const dx = anchor.x - cx;
        const dy = anchor.y - cy;
        return { visible: true, centerDistSq: dx * dx + dy * dy };
      },
    });
  }

  private applyViewportCulling(layers: EngineLayers, visibleBounds = this.camera.visibleGridBounds(3.5)): void {
    if (layers.tileMap.cullToBounds(visibleBounds)) this.staticPassesDirty = true;
    layers.furniture.cullToBounds(visibleBounds);
    layers.characters.cullToBounds(visibleBounds);
  }

  private updateWorldMatrices(layers: EngineLayers): void {
    if (this.staticPassesDirty) {
      layers.passes.backdrop.updateMatrixWorld();
      layers.passes.walls.updateMatrixWorld();
      this.staticPassesDirty = false;
    }
    layers.passes.decals.updateMatrixWorld();
    layers.passes.world.updateMatrixWorld();
  }

  /** The drawing buffer really has a stencil (the lighter focus wash depends on it). */
  private hasStencil(): boolean {
    return this.renderer?.getContext().getContextAttributes()?.stencil === true;
  }

  /** Furniture a click does something with: seated desks, project whiteboards and Quest Bells. */
  private interactiveObjectIds(): Set<ObjectId> {
    const ids = new Set<ObjectId>();
    for (const seat of this.index.seats) if (seat.seatObjectId) ids.add(seat.seatObjectId);
    for (const obj of this.index.objects) {
      if (obj.kind === "quest_bell" || (obj.kind === "guild_whiteboard" && obj.projectId)) ids.add(obj.id);
    }
    return ids;
  }

  /** Backdrop → walls → (clear depth) → decals → depth-sorted world (see the module doc). */
  private renderPasses(renderer: WebGLRenderer, passes: RenderPasses): void {
    const camera = this.camera.sync();
    renderer.clear();
    renderer.render(passes.backdrop, camera);
    renderer.render(passes.walls, camera);
    renderer.clearDepth();
    renderer.render(passes.decals, camera);
    renderer.render(passes.world, camera);
  }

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

  /** True while the screen box around a placed object's floor tiles and its visual top overlaps the view. */
  private isObjectInView(obj: TownObject, top: Vec2): boolean {
    const bounds = obj.kind === "rug_pod" || !this.pack ? rugBounds(obj) : boundsOfCells(placementCells(this.pack.furniture, obj));
    let [minX, maxX, minY, maxY] = [top.x, top.x, top.y, top.y];
    for (const gx of bounds ? [bounds.minGx, bounds.maxGx] : []) {
      for (const gz of bounds ? [bounds.minGz, bounds.maxGz] : []) {
        const p = this.camera.project(gx, 0, gz);
        minX = Math.min(minX, p.x);
        maxX = Math.max(maxX, p.x);
        minY = Math.min(minY, p.y);
        maxY = Math.max(maxY, p.y);
      }
    }
    return maxX >= 0 && maxY >= 0 && minX <= this.camera.viewportWidth - this.rightInsetPx && minY <= this.camera.viewportHeight;
  }

  private pushOverlayFrame(): void {
    const layers = this.layers;
    if (!layers || this.occluded) return;
    this.frameStamp += 1;
    const viewportWidth = this.camera.viewportWidth;
    const viewportHeight = this.camera.viewportHeight;
    const viewport = { width: viewportWidth, height: viewportHeight };
    /** Integer-snapped canvas-local CSS px of a world point (`null` when behind the camera). */
    const toScreen = (world: Vec3): Vec2 | null => {
      const p = this.camera.project(world.x, world.y, world.z);
      return p.inFront ? { x: Math.round(p.x), y: Math.round(p.y) } : null;
    };
    const place = (
      key: string,
      world: Vec3 | null,
      dx: number,
      dy: number,
      occlude?: { sampleX?: number; sampleY?: number; ownerPlaneDepthSum: number; selfKey: string },
    ): void => {
      const p = world ? toScreen(world) : null;
      if (!p) {
        this.writeAnchor(key, HIDDEN_ANCHOR.x, HIDDEN_ANCHOR.y, false, 0);
        return;
      }
      const x = p.x + dx;
      const y = p.y + dy;
      const inView = isPointInViewport({ x, y }, viewport, 48);
      if (!inView) {
        this.writeAnchor(key, HIDDEN_ANCHOR.x, HIDDEN_ANCHOR.y, false, 0);
        return;
      }
      if (occlude && this.isAnchorOccluded(occlude.sampleX ?? x, occlude.sampleY ?? y, occlude.ownerPlaneDepthSum, occlude.selfKey)) {
        this.writeAnchor(key, HIDDEN_ANCHOR.x, HIDDEN_ANCHOR.y, false, 0);
        return;
      }
      this.writeAnchor(key, x, y, true, 0);
    };
    for (const item of this.overlay.getItems()) {
      if (item.kind === "project_tag") {
        this.placeProjectTag(item.key, item.projectId, viewport);
        continue;
      }
      if (item.kind === "build_actions") {
        const actionsObj = this.index.objectsById.get(item.objectId);
        let top: { x: number; y: number } | null = null;
        if (actionsObj?.kind === "rug_pod") {
          const b = rugBounds(actionsObj);
          // Anchor above the carpet's unobstructed front medallion corner; fall back to carpet center if off-screen.
          const medallion = toScreen({ x: b.maxGx - 0.6, y: 0, z: b.maxGz - 0.6 });
          const center = toScreen({ x: (b.minGx + b.maxGx) / 2, y: 0, z: (b.minGz + b.maxGz) / 2 });
          const pick = medallion && isPointInViewport(medallion, viewport, 24) ? medallion : center;
          if (pick) top = { x: pick.x, y: pick.y - 12 };
        } else {
          top = layers.furniture.getObjectScreenTop(item.objectId, (x, y, z) => this.camera.project(x, y, z));
        }
        // OverlayBuildActions includes a bottom hover bridge (`pb-2`), so `dy = 2` keeps the
        // visible toolbar 6px above the furniture's visual top while removing any dead hover gap.
        let x = top ? top.x : 0;
        let y = top ? top.y + 2 : 0;
        const visible = top !== null && actionsObj !== undefined && this.isObjectInView(actionsObj, top);
        if (this.buildActionsHold) {
          const origin = this.camera.project(0, 0, 0);
          x = origin.x + this.buildActionsHold.dx;
          y = origin.y + this.buildActionsHold.dy;
        }
        // The whole bar stays on screen while any part of the piece does.
        x = Math.round(clamp(x, 108, Math.max(108, viewport.width - this.rightInsetPx - 108)));
        y = Math.round(clamp(y, 58, Math.max(58, viewport.height - 94)));
        this.buildActionsAnchor = visible ? { x, y } : null;
        this.writeAnchor(item.key, visible ? x : HIDDEN_ANCHOR.x, visible ? y : HIDDEN_ANCHOR.y, visible, 0);
        continue;
      }
      if (item.kind === "coin_bubble" || item.kind === "arcade_screen") {
        const top = layers.furniture.getObjectScreenTop(item.objectId, (x, y, z) => this.camera.project(x, y, z));
        const x = top ? top.x : 0;
        const y = top ? top.y - 4 : 0;
        const visible = top !== null && isPointInViewport({ x, y }, viewport, 48);
        this.writeAnchor(item.key, visible ? x : HIDDEN_ANCHOR.x, visible ? y : HIDDEN_ANCHOR.y, visible, 0);
        continue;
      }
      if (item.kind === "bell_tag" || item.kind === "furniture_tip" || item.kind === "mint_tip" || item.kind === "arcade_tip") {
        // Under the bell's base, like a character's nameplate.
        const center = layers.furniture.getObjectCenter(item.objectId);
        const world = center ? { x: center.gx, y: 0, z: center.gz } : null;
        // The Mint card hides behind a docked drawer like a hovered nameplate (it clamps to the rest).
        const anchor = item.kind === "mint_tip" && world ? toScreen(world) : null;
        if (anchor && this.rightInsetPx > 0 && anchor.x > viewportWidth - this.rightInsetPx) {
          this.writeAnchor(item.key, HIDDEN_ANCHOR.x, HIDDEN_ANCHOR.y, false, 0);
          continue;
        }
        place(item.key, world, 0, 12);
        continue;
      }
      if (item.kind === "subagent_badge") {
        const subAnchor = layers.characters.getSubagentAnchor(item.seatId, item.childId);
        const headTop = subAnchor?.headTop ?? null;
        const p = headTop ? toScreen(headTop) : null;
        const ownerPlaneDepthSum = subAnchor ? subAnchor.feet.x + subAnchor.feet.z : 0;
        place(
          item.key,
          headTop,
          0,
          -2,
          subAnchor && headTop && p
            ? { sampleX: p.x, sampleY: p.y - 12, ownerPlaneDepthSum, selfKey: `${item.seatId}/${item.childId}` }
            : undefined,
        );
        continue;
      }
      const anchor = layers.characters.getSeatAnchor(item.seatId);
      const ownerPlaneDepthSum = anchor ? anchor.feet.x + anchor.feet.z : 0;
      switch (item.kind) {
        case "nameplate": {
          if (!item.hovered) {
            // Skip off-screen raycasts: check viewport bounds before querying scene occlusion.
            const feetScreen = anchor ? toScreen(anchor.feet) : null;
            if (!anchor || !feetScreen || !isPointInViewport({ x: feetScreen.x, y: feetScreen.y + 10 }, viewport, 48)) {
              this.writeAnchor(item.key, HIDDEN_ANCHOR.x, HIDDEN_ANCHOR.y, false, 0);
              break;
            }
            // Keep seated lead nameplates visible whenever their head is unobscured above the desk;
            // hide only if an opaque foreground object covers the lead's head & upper body.
            const headTop = anchor.headTop;
            const headScreen = toScreen(headTop);
            const midWorld = {
              x: (anchor.feet.x + headTop.x) / 2,
              y: (anchor.feet.y + headTop.y) / 2,
              z: (anchor.feet.z + headTop.z) / 2,
            };
            const midScreen = toScreen(midWorld);
            const fullyOccluded =
              headScreen !== null &&
              midScreen !== null &&
              this.isAnchorOccluded(headScreen.x, headScreen.y + 4, ownerPlaneDepthSum, item.seatId) &&
              this.isAnchorOccluded(midScreen.x, midScreen.y, ownerPlaneDepthSum, item.seatId);
            if (fullyOccluded) {
              this.writeAnchor(item.key, HIDDEN_ANCHOR.x, HIDDEN_ANCHOR.y, false, 0);
            } else {
              this.writeAnchor(item.key, feetScreen.x, feetScreen.y + 10, true, 0);
            }
            break;
          }
          const world = anchor?.feet ?? null;
          const { rects: obstacles, hasModalScrim } = this.readHudObstacles();
          const visibleWidth = Math.max(0, viewportWidth - this.rightInsetPx);
          const usableWidth = Math.max(0, visibleWidth - NAMEPLATE_GUTTER_PX * 2);
          const p = world ? toScreen(world) : null;
          if (hasModalScrim || !p || usableWidth < 160) {
            this.writeAnchor(item.key, HIDDEN_ANCHOR.x, HIDDEN_ANCHOR.y, false, 0);
            break;
          }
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
          const headScreenY = (anchor ? toScreen(anchor.headTop)?.y : undefined) ?? p.y - 64;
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
          const p = world ? toScreen(world) : null;
          if (!p || usableWidth < 96) {
            this.writeAnchor(item.key, HIDDEN_ANCHOR.x, HIDDEN_ANCHOR.y, false, 0);
            break;
          }
          const y = p.y - 12;
          // Suppress bubbles for speakers occluded behind an open right-hand drawer, off-screen, or foreground scene.
          // Check viewport bounds BEFORE raycasting so off-screen characters never trigger scene raycasts.
          const occludedByDrawer = this.rightInsetPx > 0 && p.x > visibleWidth;
          const inView = !occludedByDrawer && isPointInViewport({ x: p.x, y }, { width: visibleWidth, height: viewportHeight }, 48);
          const occludedByScene = inView && anchor !== null && world !== null && this.isAnchorOccluded(p.x, p.y + 4, ownerPlaneDepthSum, item.seatId);
          const visible = inView && !occludedByScene;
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
        case "unread_badge": {
          // Multi-sample lead visibility (head + upper torso) and full 36 px button fitting strictly
          // inside the usable viewport (respecting right-hand drawer inset).
          const headTop = anchor?.headTop ?? null;
          const headScreen = headTop ? toScreen(headTop) : null;
          if (!anchor || !headTop || !headScreen) {
            this.writeAnchor(item.key, HIDDEN_ANCHOR.x, HIDDEN_ANCHOR.y, false, 0);
            break;
          }
          const midScreen = toScreen({
            x: (anchor.feet.x + headTop.x) / 2,
            y: (anchor.feet.y + headTop.y) / 2,
            z: (anchor.feet.z + headTop.z) / 2,
          });
          const finalPos = resolveApprovalSealAnchor({
            headScreen,
            midScreen,
            viewport,
            rightInsetPx: this.rightInsetPx,
            raisedHandSide: layers.characters.getLeadRig(item.seatId)?.raisedHandSide,
            isPointOccluded: (sx, sy) => this.isAnchorOccluded(sx, sy, ownerPlaneDepthSum, item.seatId),
          });
          if (finalPos) this.writeAnchor(item.key, finalPos.x, finalPos.y, true, 0);
          else this.writeAnchor(item.key, HIDDEN_ANCHOR.x, HIDDEN_ANCHOR.y, false, 0);
          break;
        }
        case "edge_arrow": {
          const target = anchor ? toScreen(anchor.headTop) : null;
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
    const renderer = this.renderer;
    if (!host || !renderer) return;
    if (host.clientWidth <= 0 || host.clientHeight <= 0) return;
    const width = Math.max(1, Math.floor(host.clientWidth));
    const height = Math.max(1, Math.floor(host.clientHeight));
    this.hudObstacleCache = null;
    this.occlusionCache.clear();
    this.markRenderDirty(true);
    renderer.setPixelRatio(
      pixelRatioForViewport(
        this.graphicsQuality,
        window.devicePixelRatio || 1,
        width,
        height,
        renderer.capabilities.maxTextureSize,
      ),
    );
    renderer.setSize(width, height);
    this.camera.setViewport(width, height);
    if (this.layers) this.applyViewportCulling(this.layers);
    if (!this.sizedOnce && width > 1 && height > 1) {
      this.sizedOnce = true;
      this.camera.resetView(true);
    }
  }

  /** Re-sync WebGL backing pixel ratio whenever the window moves between 1x/2x displays. */
  private attachDprWatcher(): () => void {
    if (typeof window === "undefined" || typeof window.matchMedia !== "function") return () => undefined;
    let currentMql: MediaQueryList | null = null;
    let active = true;
    const onChange = (): void => {
      if (!active || this.destroyed) return;
      this.handleResize();
      arm();
    };
    const arm = (): void => {
      currentMql?.removeEventListener("change", onChange);
      currentMql = window.matchMedia(`(resolution: ${window.devicePixelRatio || 1}dppx)`);
      currentMql.addEventListener("change", onChange);
    };
    arm();
    return () => {
      active = false;
      currentMql?.removeEventListener("change", onChange);
      currentMql = null;
    };
  }

  /** True when canvas-local CSS point `(sx, sy)` lies inside the live canvas viewport. */
  private isLocalInsideViewport(sx: number, sy: number): boolean {
    return sx >= 0 && sy >= 0 && sx <= this.camera.viewportWidth && sy <= this.camera.viewportHeight;
  }

  // ── input ─────────────────────────────────────────────────────────────────

  private inputHandlers(): ConstructorParameters<typeof InputRouter>[2] {
    return {
      isInteractive: () => this.status === "ready",
      hitTest: (sx, sy, touch) => this.hitTestScreen(sx, sy, touch),
      onSeatContextMenu: (seatId, clientX, clientY) => {
        this.clearHoverState();
        this.callbacks.onSeatContextMenu?.(seatId, clientX, clientY);
      },
      onProjectContextMenu: (projectId, clientX, clientY) => {
        if (this.build.enabled) return false;
        this.clearHoverState();
        this.callbacks.onProjectContextMenu?.(projectId, clientX, clientY);
        return undefined;
      },
      isBuildPlacing: () => this.status === "ready" && this.build.enabled && this.activeDraft() !== null && this.objectDragId === null,
      isTileBrushing: () =>
        this.status === "ready" && this.build.enabled && (this.isTileBrushDraft() || this.isRugDraft()) && this.objectDragId === null,
      reduceMotion: () => this.reduceMotion,
      onPointerDown: () => this.clearHoverState(),
      onCameraGestureMove: () => this.markRenderDirty(true),
      onHover: (sx, sy, hit) => this.handleHover(sx, sy, hit),
      onClick: (hit, sx, sy) => this.handleClick(hit, sx, sy),
      onDragStart: (hit, sx, sy, start) => this.handleDragStart(hit, sx, sy, start),
      onDragMove: (sx, sy, vx) => this.handleDragMove(sx, sy, vx),
      onDragEnd: (sx, sy, cancelled) => this.handleDragEnd(sx, sy, cancelled),
      // A carpet draft draws its rectangle with the same press-drag-release stroke as the floor brush.
      onTileBrushStart: (sx, sy) => (this.isRugDraft() ? this.handleRugDrawStart(sx, sy) : this.handleTileBrushStart(sx, sy)),
      onTileBrushMove: (sx, sy) => (this.rugDraw ? this.handleRugDrawMove(sx, sy) : this.handleTileBrushMove(sx, sy)),
      onTileBrushEnd: (sx, sy, cancelled) =>
        this.rugDraw ? this.handleRugDrawEnd(sx, sy, cancelled) : this.handleTileBrushEnd(sx, sy, cancelled),
      onBuildMove: (sx, sy) => {
        if (this.status !== "ready") return;
        this.lastPointer = { x: sx, y: sy };
        this.updateBuildPreview(sx, sy);
      },
      onBuildCommit: (sx, sy) => {
        if (this.status !== "ready" || !this.isLocalInsideViewport(sx, sy)) return;
        if (this.isTileBrushDraft()) return;
        const draft = this.activeDraft();
        if (draft?.mode === "wall") {
          const wall = this.wallAtScreen(sx, sy);
          if (wall && isWallStyle(draft.assetId)) this.callbacks.onBuildWall?.(wall.side, wall.slot, draft.assetId);
          return;
        }
        this.updateBuildPreview(sx, sy);
        if (this.buildPreview?.valid) this.callbacks.onBuildPlace?.(this.buildPreview);
      },
    };
  }

  private handleHover(sx: number, sy: number, hit: CampusHitResult | null): void {
    this.lastPointer = sx < 0 ? null : { x: sx, y: sy };
    if (sx < 0 && this.isTileBrushDraft() && !this.tileBrushActive) {
      this.setBuildPreview(null);
    }
    if (sx < 0 && this.layers?.tileMap.setHoveredWall(null)) this.markStaticDirty();
    const signature = hit ? JSON.stringify(hit) : "";
    const canvas = this.renderer?.domElement;
    if (canvas) {
      const resizeCursor =
        this.build.enabled && !this.activeDraft() && hit?.kind === "pod_rug" && hit.rugResize
          ? cursorForRugResize(hit.rugResize.edge)
          : null;
      const interactive = hit !== null && hit.kind !== "tile";
      canvas.style.cursor =
        this.build.enabled && this.activeDraft()
          ? "crosshair"
          : resizeCursor ?? (interactive ? "pointer" : "grab");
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
      if (this.build.enabled) {
        this.syncBuildActionsHover(sx, sy, hit);
      }
      return;
    }
    this.hoverSignature = signature;
    this.markRenderDirty(false);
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
    const hoveredObject = !this.build.enabled && !this.isHoverBlocked() && hit?.kind === "object" ? this.index.objectsById.get(hit.objectId) : undefined;
    this.setHoveredBell(hoveredObject?.kind === "quest_bell" ? hoveredObject.id : null);
    const tipAsset = hoveredObject?.assetId;
    const hasTip =
      hoveredObject !== undefined &&
      ((hoveredObject.kind === "decor" && furnitureActionFor(tipAsset) !== null) || tipAsset === COIN_MINT_ASSET_ID || tipAsset === "prop_arcade");
    this.setHoveredTip(hasTip && hoveredObject ? hoveredObject.id : null);
    this.syncBuildActionsHover(sx, sy, hit);
    this.syncBuildRugHighlightFromHover(hit);
    this.callbacks.onHoverChange?.(hit);
  }

  /** Funnel from the last hover point on the active furniture piece up to its floating quick actions bar. */
  private isPointerInBuildActionsCorridor(sx: number, sy: number): boolean {
    const anchor = this.buildActionsAnchor;
    if (!anchor) return false;
    const x0 = anchor.x - 92;
    const x1 = anchor.x + 92;
    const y0 = anchor.y - 48;
    const y1 = anchor.y + 6;
    if (sx >= x0 - 8 && sx <= x1 + 8 && sy >= y0 - 8 && sy <= y1 + 8) return true;
    const origin = this.lastBuildObjectHoverScreen;
    if (!origin) return false;
    const edges: Array<readonly [number, number, number, number]> = [];
    if (origin.y > y1) edges.push([x0, y1, x1, y1]);
    else if (origin.y < y0) edges.push([x0, y0, x1, y0]);
    if (origin.x < x0) edges.push([x0, y0, x0, y1]);
    else if (origin.x > x1) edges.push([x1, y0, x1, y1]);
    if (edges.length === 0) return false;
    const padSq = BUILD_ACTIONS_CORRIDOR_PAD_PX * BUILD_ACTIONS_CORRIDOR_PAD_PX;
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

  private clearBuildActionsSwitchTimer(): void {
    if (this.buildActionsSwitchTimer !== null) clearTimeout(this.buildActionsSwitchTimer);
    this.buildActionsSwitchTimer = null;
    this.buildActionsPendingObjectId = null;
  }

  private syncBuildActionsHover(sx: number, sy: number, hit: CampusHitResult | null): void {
    if (!this.build.enabled || this.activeDraft()) {
      this.setBuildActionsTarget(null, true);
      return;
    }
    if (this.buildActionsPinned) return;
    const hitObjectId = this.buildObjectAt(hit, sx, sy);
    if (hitObjectId !== null && hitObjectId === this.buildActionsObjectId) {
      if (sx >= 0) this.lastBuildObjectHoverScreen = { x: sx, y: sy };
      this.clearBuildActionsSwitchTimer();
      this.setBuildActionsTarget(hitObjectId);
      return;
    }
    if (this.buildActionsHovered) {
      this.clearBuildActionsSwitchTimer();
      if (this.buildActionsTimer !== null) {
        clearTimeout(this.buildActionsTimer);
        this.buildActionsTimer = null;
      }
      return;
    }
    const inCorridor = this.buildActionsObjectId !== null && sx >= 0 && this.isPointerInBuildActionsCorridor(sx, sy);
    if (hitObjectId !== null) {
      if (inCorridor) {
        if (this.buildActionsTimer !== null) {
          clearTimeout(this.buildActionsTimer);
          this.buildActionsTimer = null;
        }
        if (this.buildActionsPendingObjectId !== hitObjectId) {
          this.clearBuildActionsSwitchTimer();
          this.buildActionsPendingObjectId = hitObjectId;
          this.buildActionsSwitchTimer = setTimeout(() => {
            this.buildActionsSwitchTimer = null;
            const nextId = this.buildActionsPendingObjectId;
            this.buildActionsPendingObjectId = null;
            if (!this.buildActionsHovered && nextId !== null && this.build.enabled && !this.activeDraft()) {
              this.setBuildActionsTarget(nextId);
              if (this.lastPointer) this.lastBuildObjectHoverScreen = { ...this.lastPointer };
            }
          }, BUILD_ACTIONS_CORRIDOR_SWITCH_MS);
        }
        return;
      }
      this.clearBuildActionsSwitchTimer();
      this.setBuildActionsTarget(hitObjectId);
      this.lastBuildObjectHoverScreen = sx >= 0 ? { x: sx, y: sy } : null;
      return;
    }
    this.clearBuildActionsSwitchTimer();
    if (inCorridor) {
      if (this.buildActionsTimer !== null) {
        clearTimeout(this.buildActionsTimer);
        this.buildActionsTimer = null;
      }
      return;
    }
    this.setBuildActionsTarget(null);
  }

  /** Show quick actions over `objectId` now; hide them after a generous grace unless the pointer is on them. */
  private setBuildActionsTarget(objectId: ObjectId | null, immediate = false): void {
    if (objectId !== null || immediate) {
      if (this.buildActionsTimer !== null) clearTimeout(this.buildActionsTimer);
      this.buildActionsTimer = null;
      if (immediate) {
        this.clearBuildActionsSwitchTimer();
        this.buildActionsHovered = false;
        this.buildActionsPinned = false;
        this.buildActionsHold = null;
        this.buildActionsAnchor = null;
        this.lastBuildObjectHoverScreen = null;
      }
      if (objectId === this.buildActionsObjectId) return;
      this.buildActionsObjectId = objectId;
      if (objectId === null) {
        this.buildActionsAnchor = null;
        this.lastBuildObjectHoverScreen = null;
        if (this.buildRugTarget && this.buildRugTarget.activeHandle === null) {
          this.setBuildRugHighlight(null);
        }
      }
      this.refreshOverlayItems();
      return;
    }
    if (this.buildActionsObjectId === null || this.buildActionsHovered || this.buildActionsPinned || this.buildActionsTimer !== null) return;
    this.buildActionsTimer = setTimeout(() => {
      this.buildActionsTimer = null;
      if (!this.buildActionsHovered) this.setBuildActionsTarget(null, true);
    }, BUILD_ACTIONS_GRACE_MS);
  }

  /** The pointer entered or left the quick actions over a piece of furniture. */
  setBuildActionsHover(hovered: boolean): void {
    this.buildActionsHovered = hovered;
    if (hovered) {
      this.clearBuildActionsSwitchTimer();
      if (this.buildActionsTimer !== null) {
        clearTimeout(this.buildActionsTimer);
        this.buildActionsTimer = null;
      }
    }
    if (!hovered) {
      if (this.buildActionsHold) {
        this.buildActionsHold = null;
        this.markRenderDirty(false);
      }
      this.setBuildActionsTarget(null);
    }
  }

  /** Select a piece of furniture or a carpet: its quick actions stay until a click elsewhere, a drag or Escape. */
  private pinBuildActions(objectId: ObjectId): void {
    if (objectId !== this.buildActionsObjectId) this.setBuildActionsTarget(objectId, true);
    this.clearBuildActionsSwitchTimer();
    if (this.buildActionsTimer !== null) clearTimeout(this.buildActionsTimer);
    this.buildActionsTimer = null;
    this.buildActionsHold = null;
    this.buildActionsPinned = true;
    this.syncBuildRugHighlightFromActiveTarget();
    this.markRenderDirty(false);
  }

  /** A turn from the quick actions: the bar stays open and in place, so the same button can be pressed again. */
  turnFromBuildActions(objectId: ObjectId, quarterTurns: 1 | 2): boolean {
    const anchor = this.buildActionsObjectId === objectId ? this.buildActionsAnchor : null;
    this.pinBuildActions(objectId);
    if (anchor) {
      const origin = this.camera.project(0, 0, 0);
      this.buildActionsHold = { dx: anchor.x - origin.x, dy: anchor.y - origin.y };
    }
    return this.turnObject(objectId, quarterTurns);
  }

  /** Hide the quick actions at once (an action was taken). */
  dismissBuildActions(): void {
    this.setBuildActionsTarget(null, true);
  }

  private setHoveredBell(objectId: ObjectId | null): void {
    if (objectId === this.hoveredBellId) return;
    this.hoveredBellId = objectId;
    this.refreshOverlayItems();
  }

  private setHoveredTip(objectId: ObjectId | null): void {
    if (objectId === this.hoveredTipObjectId) return;
    this.hoveredTipObjectId = objectId;
    this.refreshOverlayItems();
  }

  /** The hovered bell's label: the live project of the carpet under it. */
  private bellTagItem(): BellTagOverlayItem | null {
    const bell = this.hoveredBellId ? this.index.objectsById.get(this.hoveredBellId) : undefined;
    if (!bell) return null;
    const projectId = carpetAt(this.index.objects, bell.gx, bell.gz)?.projectId ?? null;
    const pod = projectId ? this.index.podsById.get(projectId) : undefined;
    const live = pod && pod.orphanedAt === null ? pod : null;
    return {
      key: `bell:${bell.id}`,
      kind: "bell_tag",
      objectId: bell.id,
      project: live ? { name: live.name, accentColor: live.accentColor, shapeGlyph: live.shapeGlyph } : null,
    };
  }

  private handleClick(hit: CampusHitResult | null, sx: number, sy: number): void {
    if (this.status !== "ready") return;
    const cb = this.callbacks;
    if (this.build.enabled) {
      if (this.isTileBrushDraft()) return;
      const objectId = this.buildObjectAt(hit, sx, sy);
      if (objectId) this.pinBuildActions(objectId);
      else this.dismissBuildActions();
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
      case "object": {
        this.clearHoverState();
        const assetId = this.index.objectsById.get(hit.objectId)?.assetId;
        if (assetId === COIN_MINT_ASSET_ID) {
          cb.onCollectMint?.(hit.objectId);
          return;
        }
        if (assetId === "prop_arcade") {
          cb.onOpenArcade?.(hit.objectId);
          return;
        }
        cb.onSelectObject?.(hit.objectId);
        cb.onInspectStation?.(hit.objectId);
        return;
      }
      case "pod_rug":
        this.clearHoverState();
        cb.onOpenProjectTalk?.(hit.projectId);
        return;
      default: {
        const sel = this.scene.selection;
        if (sel.seatId) cb.onSelectSeat?.(null);
        if (sel.objectId) cb.onSelectObject?.(null);
      }
    }
  }

  /** The furniture or Project Carpet a Build Mode hit at a screen point stands for. */
  private buildObjectAt(hit: CampusHitResult | null, sx: number, sy: number): ObjectId | null {
    if (hit?.kind === "object") return hit.objectId;
    if (hit?.kind !== "pod_rug") return null;
    return hit.rugResize?.objectId ?? this.carpetObjectAt(hit.projectId, sx, sy);
  }

  /** The pod's own Project Carpet object under a screen point, if it has one. */
  private carpetObjectAt(projectId: ProjectId, sx: number, sy: number): ObjectId | null {
    const pack = this.pack;
    if (!pack) return null;
    const g = this.camera.screenToGround(sx, sy);
    const carpet = this.index.objects.find(
      (o) => o.kind === "rug_pod" && o.projectId === projectId && boundsContainTile(rugBounds(o), g.gx, g.gz),
    );
    return carpet?.id ?? null;
  }

  private handleDragStart(hit: CampusHitResult, sx: number, sy: number, start: Vec2 = { x: sx, y: sy }): boolean {
    const layers = this.layers;
    if (!layers || this.status !== "ready" || this.hasActiveDrag()) return false;
    if (this.build.enabled) {
      if (this.isTileBrushDraft()) return false;
      if (hit.kind === "pod_rug" && hit.rugResize) {
        const pack = this.pack;
        const obj = this.index.objectsById.get(hit.rugResize.objectId);
        if (!pack || !obj || obj.kind !== "rug_pod") return false;
        this.dismissBuildActions();
        this.clearHoverState();
        const startBounds = rugBounds(obj);
        this.rugResizeDrag = {
          objectId: obj.id,
          projectId: obj.projectId,
          startBounds,
          edge: hit.rugResize.edge,
          protectedCells: protectedCarpetStationCells(obj, startBounds, this.index.objects, pack.furniture),
        };
        this.setBuildRugHighlight(null);
        this.syncMovingPodVisual();
        const canvas = this.renderer?.domElement;
        if (canvas) canvas.style.cursor = cursorForRugResize(hit.rugResize.edge);
        this.lastPointer = { x: sx, y: sy };
        this.updateRugResizePreview(sx, sy);
        return true;
      }
      const obj = this.index.objectsById.get(this.buildObjectAt(hit, start.x, start.y) ?? "");
      if (!obj || !this.pack) return false;
      this.dismissBuildActions();
      this.clearHoverState();
      this.objectDragId = obj.id;
      const grabOffset = grabOffsetForObject(this.pack.furniture, obj, this.camera.screenToGround(start.x, start.y));
      this.localDraft = { assetId: obj.assetId, stationKind: obj.kind, rot: normalizeRot(obj.rot), movingObjectId: obj.id, grabOffset };
      layers.furniture.setMovingObject(obj.id);
      this.callbacks.onBuildPickUp?.(obj.id, grabOffset);
      this.lastPointer = { x: sx, y: sy };
      this.updateBuildPreview(sx, sy);
      return true;
    }
    if (hit.kind !== "seat") return false;
    // View-only campuses (e.g. Pocket preview without `onCharacterDrop`) keep touch/pointer drag as pan.
    if (!this.characterDropEnabled) return false;
    const local = { x: sx, y: sy };
    if (!layers.characters.beginSeatDrag(hit.seatId, this.dragPointFor(local))) return false;
    // Re-aim with this rig's own grab height so the scruff sits under the pointer.
    layers.characters.moveDrag(this.dragPointFor(local), 0);
    this.clearHoverState();
    this.beginCharacterDrag({ kind: "campus", seatId: hit.seatId });
    this.dragScreen = local;
    this.updateDropPreview(sx, sy);
    return true;
  }

  private handleDragMove(sx: number, sy: number, vx: number): void {
    if (this.status !== "ready") return;
    if (this.rugResizeDrag) {
      this.lastPointer = { x: sx, y: sy };
      this.updateRugResizePreview(sx, sy);
      return;
    }
    if (this.objectDragId) {
      this.lastPointer = { x: sx, y: sy };
      this.updateBuildPreview(sx, sy);
      return;
    }
    this.dragScreen = { x: sx, y: sy };
    this.layers?.characters.moveDrag(this.dragPointFor(this.dragScreen), vx);
    this.updateDropPreview(sx, sy);
  }

  private handleDragEnd(sx: number, sy: number, cancelled: boolean): void {
    const inBounds = this.isLocalInsideViewport(sx, sy);
    const effectiveCancel = cancelled || !inBounds || this.status !== "ready";
    if (this.rugResizeDrag) {
      const drag = this.rugResizeDrag;
      if (!effectiveCancel) this.updateRugResizePreview(sx, sy);
      const preview = this.buildPreview;
      this.clearRugResizeDrag();
      const changed =
        preview?.rugSize !== undefined &&
        !rugBoundsEqual(drag.startBounds, {
          minGx: preview.gx,
          minGz: preview.gz,
          maxGx: preview.gx + preview.rugSize.w,
          maxGz: preview.gz + preview.rugSize.h,
        });
      if (!effectiveCancel && preview?.valid && changed) {
        this.callbacks.onBuildPlace?.(preview);
      } else if (!effectiveCancel && preview && !preview.valid && preview.blockedReason === "drops_station") {
        pushToast({ tone: "warning", title: translateCurrent("build.carpet.stationsProtected") });
      }
      this.setBuildPreview(null);
      this.markRenderDirty(true);
      return;
    }
    if (this.objectDragId) {
      this.objectDragId = null;
      if (!effectiveCancel) {
        this.updateBuildPreview(sx, sy);
      }
      const preview = this.buildPreview;
      if (!effectiveCancel && preview?.valid) this.callbacks.onBuildPlace?.(preview);
      else this.callbacks.onBuildCancel?.();
      this.localDraft = null;
      this.layers?.furniture.setMovingObject(this.build.draft?.movingObjectId ?? null);
      this.refreshBuildPreview();
      this.markRenderDirty(true);
      return;
    }
    const source = this.dragSource;
    const layers = this.layers;
    const draggedSeatId = characterDragSeatId(source);
    const dropCancelled = effectiveCancel || !this.characterDropEnabled;
    if (!dropCancelled) {
      // Re-aim from actual release coordinates + live camera so stale cached frames never commit.
      layers?.characters.moveDrag(this.dragPointFor({ x: sx, y: sy }), 0);
    }
    const freshCompat = !dropCancelled
      ? this.computeCompatibility(draggedSeatId ? this.index.seatsById.get(draggedSeatId) ?? null : null)
      : null;
    const target: CampusDropTarget = dropCancelled ? { kind: "none" } : this.dropTargetAt(sx, sy, freshCompat);
    const held = layers?.characters.dragPoint ?? null;
    const release: GridPoint = held ? { gx: held.x, gz: held.z } : this.camera.screenToGround(sx, sy);
    const landing = this.landingFor(target, release, draggedSeatId);
    layers?.characters.endDrag(landing, this.reduceMotion);
    this.dragScreen = null;
    this.endCharacterDrag();
    this.markRenderDirty(true);
    if (!dropCancelled && source) this.finishDrop(source, this.landedTarget(target, landing));
  }

  private attachHotkeys(): () => void {
    const onKey = (event: KeyboardEvent): void => {
      if (this.status !== "ready" || !isCanvasHotkeyAllowed(event)) return;
      if (event.key === "Escape") {
        if (this.hasActiveDrag()) this.cancelAllDrags();
        else if (this.build.enabled && this.activeDraft()) {
          this.localDraft = null;
          this.callbacks.onBuildCancel?.();
        } else if (this.buildActionsPinned) {
          this.dismissBuildActions();
        } else if (this.hoveredSeatId !== null || this.hoveredPodId !== null || this.seatHover.hasWork || this.podHover.hasWork) {
          this.clearHoverState();
        }
        return;
      }
      if ((event.key === "r" || event.key === "R") && this.build.enabled && !event.ctrlKey && !event.metaKey && !event.altKey) {
        if (this.isTileBrushDraft()) return;
        if (this.localDraft) {
          this.localDraft = rotateBuildDraft(this.localDraft);
          this.refreshBuildPreview();
        } else if (this.build.draft) {
          this.callbacks.onBuildRotate?.();
        } else {
          this.rotateHoveredObject();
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
    this.floorPreview = null;
    this.dragCompat = null;
    this.layers?.furniture.setDragCompatibility(null);
    this.markRenderDirty(true);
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

  private dropTargetAt(
    sx: number,
    sy: number,
    compatOverride?: ReadonlyMap<ObjectId, boolean> | null,
  ): CampusDropTarget {
    const layers = this.layers;
    if (!layers || !this.isLocalInsideViewport(sx, sy)) return { kind: "none" };
    const compat = compatOverride ?? this.dragCompat;
    // A held character lands straight below itself (its contact shadow); HTML5 drags without a
    // lifted 3D ghost use the pointer's floor point & sprite ray.
    const held = layers.characters.dragPoint;
    const landing: GridPoint = held ? { gx: held.x, gz: held.z } : this.camera.screenToGround(sx, sy);
    const pointed = held ? null : layers.furniture.hitTestRay(this.camera.rayAt(sx, sy));
    const gx = Math.floor(landing.gx);
    const gz = Math.floor(landing.gz);
    const below = layers.furniture.objectAtCell(gx, gz);
    const nearestCompatibleSeatId = compat
      ? layers.furniture.nearestSeatWithin(landing, DROP_SEAT_SNAP_TILES, compat, true)
      : null;
    const nearestIncompatibleSeatId = compat
      ? layers.furniture.nearestSeatWithin(landing, OCCUPIED_SEAT_SNAP_TILES, compat, false)
      : null;
    const pack = this.pack;
    const blocked = pack ? this.furnitureOccupancy(pack.furniture, null) : null;
    const cellOccupied = blocked?.has(cellKey(gx, gz)) ?? false;
    const floorOpen = this.index.walkable.has(cellKey(gx, gz)) && !cellOccupied;
    return resolveDropTarget({
      held: held !== null,
      landing,
      pointedObjectId: pointed?.kind === "object" ? pointed.objectId : null,
      belowObjectId: below,
      nearestCompatibleSeatId,
      nearestIncompatibleSeatId,
      compat: compat ?? null,
      floorOpen,
      projectId: floorOpen ? layers.tileMap.hitTestPodRug(landing) : null,
    });
  }

  /** Ring under the held character previewing where (and how) it will land. */
  private updateDropPreview(sx: number, sy: number): void {
    const layers = this.layers;
    const held = layers?.characters.dragPoint;
    if (!layers || !held) return;
    const target = this.dropTargetAt(sx, sy);
    const shadow = { gx: held.x, gz: held.z };
    let marker: DropMarker;
    if (target.kind === "station" && target.compatible) {
      const seat = layers.furniture.getSeatAnchor(target.objectId);
      marker = { point: seat?.point ?? shadow, tone: "seat" };
    } else if (target.kind === "floor") {
      // Beside another character the ring moves to the free tile she will actually land on.
      marker = { point: this.landingFor(target, shadow, characterDragSeatId(this.dragSource)).point, tone: "floor" };
    } else {
      marker = { point: shadow, tone: "invalid" };
    }
    this.floorPreview = target.kind === "floor" ? { target, release: shadow, point: marker.point } : null;
    layers.characters.setDropMarker(marker);
  }

  /**
   * While a held character hovers open floor, the ring follows the landing tile as others walk in or
   * out, appear, vanish or release a reservation (release recomputes the same way). No raycasts; a no-op
   * unless a character is held over open floor.
   */
  private refreshFloorPreview(layers: EngineLayers): void {
    const preview = this.floorPreview;
    if (!preview || !layers.characters.isDragging) return;
    const point = this.landingFor(preview.target, preview.release, characterDragSeatId(this.dragSource)).point;
    if (point.gx === preview.point.gx && point.gz === preview.point.gz) return;
    preview.point = point;
    layers.characters.setDropMarker({ point, tone: "floor" });
  }

  /**
   * Where a released campus character touches down and whether it lands directly or walks there. Open
   * floor counts as taken where another character stands, is walking to, or is parked (`seatId` is the
   * one being dropped), so a drop beside someone lands on the nearest free tile instead.
   */
  private landingFor(target: CampusDropTarget, release: GridPoint, seatId: SeatId | null): DragLanding {
    const pack = this.pack;
    const blocked = pack ? this.furnitureOccupancy(pack.furniture, null) : new Map<string, ObjectId>();
    const taken = this.layers?.characters.landingBlockedCells(seatId) ?? new Set<string>();
    const isFree = (gx: number, gz: number): boolean => {
      const key = cellKey(gx, gz);
      return this.index.walkable.has(key) && !blocked.has(key) && !taken.has(key);
    };
    return planDragLanding(target, release, {
      seatOf: (objectId) => this.layers?.furniture.getSeatAnchor(objectId) ?? null,
      freeFloor: (point) => nearestFreeFloorPoint(point, this.index.tiles, isFree, this.index.bounds),
      walkOnDrop: this.walkOnDrop,
      originPoint: this.layers?.characters.dragOrigin ?? null,
    });
  }

  /** Dock / HTML5 drops use the exact same unified landing planner as campus pointer drags. */
  private applyDropHome(seatId: SeatId, target: CampusDropTarget, release: GridPoint): DragLanding | null {
    const layers = this.layers;
    if (!layers || !this.characterDropEnabled) return null;
    const landing = this.landingFor(target, release, seatId);
    if (!landing.home) return landing;
    if (landing.mode === "walk") {
      layers.characters.setPendingHome(seatId, landing.home.home, landing.home.kind, "walk");
    } else {
      layers.characters.placeSeatDirect(seatId, landing.home.home, landing.home.kind);
    }
    return landing;
  }

  /** The floor tile and project carpet she actually landed on (see `landedDropTarget`). */
  private landedTarget(target: CampusDropTarget, landing: DragLanding | null): CampusDropTarget {
    const tileMap = this.layers?.tileMap;
    return landedDropTarget(target, landing, (point) => tileMap?.hitTestPodRug(point) ?? null);
  }

  private finishDrop(source: CharacterDragSource, target: CampusDropTarget): void {
    this.callbacks.onCharacterDrop?.({ source, target });
  }

  /**
   * Feet position (world) for a held character so its grab point stays under the pointer: the
   * pointer ray meets the grab height above `DRAG_LIFT_UNITS`, and the feet hang straight below it.
   */
  private dragPointFor(local: Vec2): Vec3 {
    const hang = this.layers?.characters.dragHangHeight || DEFAULT_DRAG_HANG_UNITS;
    const grabY = DRAG_LIFT_UNITS + hang;
    const g = this.camera.screenToGround(local.x, local.y, grabY);
    const b = this.index.bounds;
    return {
      x: clamp(g.gx, b.minGx - 1, b.maxGx + 1),
      y: DRAG_LIFT_UNITS,
      z: clamp(g.gz, b.minGz - 1, b.maxGz + 1),
    };
  }

  private clientToLocal(clientX: number, clientY: number): Vec2 {
    const rect = this.renderer?.domElement.getBoundingClientRect();
    return rect ? { x: clientX - rect.left, y: clientY - rect.top } : { x: clientX, y: clientY };
  }

  private isInsideCanvas(clientX: number, clientY: number): boolean {
    const rect = this.renderer?.domElement.getBoundingClientRect();
    return !!rect && clientX >= rect.left && clientX <= rect.right && clientY >= rect.top && clientY <= rect.bottom;
  }

  // ── build mode ────────────────────────────────────────────────────────────

  private activeDraft(): BuildPlacementDraft | null {
    if (!this.build.enabled) return null;
    return this.localDraft ?? this.build.draft;
  }

  private isTileBrushDraft(): boolean {
    return this.activeDraft()?.mode === "tile";
  }

  private isRugDraft(): boolean {
    const draft = this.activeDraft();
    return draft !== null && draft.mode !== "tile" && draft.stationKind === "rug_pod";
  }

  private handleRugDrawStart(sx: number, sy: number): boolean {
    if (this.status !== "ready" || this.hasActiveDrag()) return false;
    const ground = this.camera.screenToGround(sx, sy);
    this.rugDraw = { anchor: { gx: Math.floor(ground.gx), gz: Math.floor(ground.gz) }, dragged: false };
    this.lastPointer = { x: sx, y: sy };
    this.updateBuildPreview(sx, sy);
    return true;
  }

  private handleRugDrawMove(sx: number, sy: number): void {
    if (!this.rugDraw || this.status !== "ready") return;
    this.lastPointer = { x: sx, y: sy };
    this.updateBuildPreview(sx, sy);
  }

  private handleRugDrawEnd(sx: number, sy: number, cancelled: boolean): void {
    if (!this.rugDraw) return;
    const inside = this.isLocalInsideViewport(sx, sy);
    const live = !cancelled && inside && this.status === "ready" && this.isRugDraft();
    if (live) this.updateBuildPreview(sx, sy);
    const preview = this.buildPreview;
    this.rugDraw = null;
    if (live && preview?.valid) {
      this.callbacks.onBuildPlace?.(preview);
    } else if (live && preview && !preview.valid && preview.blockedReason === "drops_station") {
      pushToast({ tone: "warning", title: translateCurrent("build.carpet.stationsProtected") });
    }
    if (inside && !cancelled) {
      this.lastPointer = { x: sx, y: sy };
      this.updateBuildPreview(sx, sy);
    } else {
      this.lastPointer = null;
      this.setBuildPreview(null);
    }
  }

  /** The rectangle being drawn from the press tile to `tile`, as a carpet corner and rot-0 size; null until the pointer leaves the press tile. */
  private drawnRug(tile: { gx: number; gz: number }, rot: number): { gx: number; gz: number; w: number; h: number } | null {
    const draw = this.rugDraw;
    if (!draw) return null;
    if (!draw.dragged && tile.gx === draw.anchor.gx && tile.gz === draw.anchor.gz) return null;
    draw.dragged = true;
    const span = (from: number, to: number): [number, number] =>
      to >= from ? [from, Math.min(to, from + RUG_MAX_SPAN - 1)] : [Math.max(to, from - RUG_MAX_SPAN + 1), from];
    const [x0, x1] = span(draw.anchor.gx, tile.gx);
    const [z0, z1] = span(draw.anchor.gz, tile.gz);
    const spanX = x1 - x0 + 1;
    const spanZ = z1 - z0 + 1;
    // Stored sizes are rot-0 (`rugBounds` swaps them back for quarter turns).
    const quarterTurn = normalizeRot(rot) % 2 === 1;
    return { gx: x0, gz: z0, w: quarterTurn ? spanZ : spanX, h: quarterTurn ? spanX : spanZ };
  }

  /** Cells under every other Project Carpet: carpets may touch but never overlap, so each tile belongs to one project. */
  private carpetOccupancy(_furniture: FurnitureManifest, excludeObjectId: ObjectId | null): Map<string, ObjectId> {
    const occupancy = new Map<string, ObjectId>();
    for (const object of this.index.objects) {
      if (object.kind !== "rug_pod" || object.id === excludeObjectId) continue;
      for (const cell of cellsOfBounds(rugBounds(object))) occupancy.set(cellKey(cell.gx, cell.gz), object.id);
    }
    return occupancy;
  }

  /** Cells of the carpets of projects other than this seat's (an agent's errand never ends there). */
  private foreignCarpetCells(seatId: SeatId): Set<string> {
    const cells = new Set<string>();
    const projectId = this.index.seatsById.get(seatId)?.projectId;
    if (!projectId) return cells;
    for (const object of this.index.objects) {
      if (object.kind !== "rug_pod" || object.projectId === null || object.projectId === projectId) continue;
      for (const cell of cellsOfBounds(rugBounds(object))) cells.add(cellKey(cell.gx, cell.gz));
    }
    return cells;
  }

  private resetTileBrushState(hideGhost: boolean): void {
    const hadStroke = this.tileBrushActive || this.tileBrushStroke.size > 0;
    this.tileBrushActive = false;
    this.tileBrushAssetId = null;
    this.tileBrushLastTile = null;
    this.tileBrushCapNotified = false;
    this.tileBrushStroke.clear();
    if (hadStroke) {
      if (this.layers?.tileMap.setPreviewTiles(null)) {
        this.staticPassesDirty = true;
        this.markRenderDirty();
      }
    }
    if (hideGhost) {
      this.setBuildPreview(null);
    }
  }

  private cancelTileBrush(): void {
    if (this.tileBrushActive) {
      this.input?.cancel();
    }
    this.resetTileBrushState(true);
  }

  private handleTileBrushStart(sx: number, sy: number): boolean {
    if (this.status !== "ready" || !this.isTileBrushDraft() || this.hasActiveDrag()) return false;
    const draft = this.activeDraft();
    if (!draft) return false;
    this.tileBrushActive = true;
    this.tileBrushAssetId = draft.assetId;
    this.tileBrushLastTile = null;
    this.tileBrushCapNotified = false;
    this.tileBrushStroke.clear();
    this.lastPointer = { x: sx, y: sy };
    this.accumulateBrushTileAt(sx, sy);
    return true;
  }

  private handleTileBrushMove(sx: number, sy: number): void {
    if (!this.tileBrushActive || this.status !== "ready" || !this.isTileBrushDraft()) return;
    this.lastPointer = { x: sx, y: sy };
    this.accumulateBrushTileAt(sx, sy);
  }

  private handleTileBrushEnd(sx: number, sy: number, cancelled: boolean): void {
    if (!this.tileBrushActive) return;
    const stillValid = !cancelled && this.status === "ready" && this.build.enabled && this.isTileBrushDraft();
    if (stillValid && this.isLocalInsideViewport(sx, sy)) {
      // Sample the owner's release coordinates (including Bresenham gap cells) before finalizing the stroke.
      this.accumulateBrushTileAt(sx, sy);
    }
    const strokeTiles = [...this.tileBrushStroke.values()];
    const assetId = this.tileBrushAssetId;
    this.resetTileBrushState(cancelled || !stillValid);
    if (cancelled || !stillValid) {
      this.lastPointer = null;
      return;
    }
    if (strokeTiles.length > 0 && assetId) {
      const first = strokeTiles[0]!;
      this.callbacks.onBuildPlace?.({
        assetId,
        stationKind: "decor",
        mode: "tile",
        gx: first.gx,
        gz: first.gz,
        rot: 0,
        cells: strokeTiles.map((tile) => ({ gx: tile.gx, gz: tile.gz })),
        valid: true,
        blockedReason: null,
        snappedProjectId: null,
        movingObjectId: null,
      });
    }
    if (this.isLocalInsideViewport(sx, sy)) {
      this.lastPointer = { x: sx, y: sy };
      this.updateBuildPreview(sx, sy);
    } else {
      this.lastPointer = null;
      this.setBuildPreview(null);
    }
  }

  private accumulateBrushTileAt(sx: number, sy: number): void {
    if (this.status !== "ready" || !this.isLocalInsideViewport(sx, sy)) return;
    this.updateBuildPreview(sx, sy);
    const preview = this.buildPreview;
    const assetId = this.tileBrushAssetId;
    if (!preview || preview.mode !== "tile" || !assetId || preview.assetId !== assetId) return;

    const target = { gx: preview.gx, gz: preview.gz };
    const { cells: lineCells, nextLastTile } = sampleBrushStrokeSegment(
      this.tileBrushLastTile,
      target,
      this.index.walkable,
    );
    // Always advance interpolation origin on every in-viewport pointer sample (even over void!)
    // so dragging across a void gap never bridges an unintended walkable chord.
    this.tileBrushLastTile = nextLastTile;

    const tilesByCell = new Set(this.index.tiles.map((tile) => cellKey(tile.gx, tile.gz)));
    const { addedAny, capBlocked } = accumulateBrushStrokeCells(
      this.tileBrushStroke,
      lineCells,
      this.index.walkable,
      tilesByCell,
      assetId,
      MAX_FLOOR_BRUSH_STROKE_TILES,
    );
    if (capBlocked && !this.tileBrushCapNotified) {
      this.tileBrushCapNotified = true;
      pushToast({
        tone: "warning",
        title: translateCurrent("build.layout.importTooLarge"),
      });
    }
    if (addedAny && this.layers?.tileMap.setPreviewTiles(this.tileBrushStroke)) {
      this.staticPassesDirty = true;
      this.markRenderDirty();
    }
    if (capBlocked && preview.valid) {
      const cappedPreview: BuildPlacementPreview = {
        ...preview,
        valid: false,
        blockedReason: "out_of_bounds",
      };
      this.layers?.ghost.show(cappedPreview, null, null);
      this.setBuildPreview(cappedPreview);
    }
  }

  /** Computes the pick-up grab offset for an external button (e.g. Build Actions Move). */
  pickUpGrabOffset(objectId: ObjectId, clientX?: number, clientY?: number): GridCoord | undefined {
    const pack = this.pack;
    const obj = this.index.objectsById.get(objectId);
    if (!pack || !obj) return undefined;
    if (clientX !== undefined && clientY !== undefined) {
      const local = this.clientToLocal(clientX, clientY);
      this.lastPointer = local;
      return grabOffsetForObject(pack.furniture, obj, this.camera.screenToGround(local.x, local.y));
    }
    return centerGrabOffsetForObject(pack.furniture, obj);
  }

  private refreshBuildPreview(): void {
    if (this.rugResizeDrag) {
      if (!this.index.objectsById.has(this.rugResizeDrag.objectId)) {
        this.clearRugResizeDrag();
        this.setBuildPreview(null);
        return;
      }
      if (this.lastPointer) this.updateRugResizePreview(this.lastPointer.x, this.lastPointer.y);
      return;
    }
    if (this.lastPointer && this.activeDraft()) this.updateBuildPreview(this.lastPointer.x, this.lastPointer.y);
    else {
      if (this.layers?.tileMap.setHoveredWall(null)) this.markStaticDirty();
      this.setBuildPreview(null);
    }
  }

  /** Back-wall segment under a canvas point (Build Mode wall brush). */
  private wallAtScreen(sx: number, sy: number): { side: "nw" | "ne"; slot: number } | null {
    if (sx < 0 || !this.layers) return null;
    const world = this.camera.screenToWorld(sx, sy);
    return this.layers.tileMap.hitTestWall(world.x, world.y);
  }

  private markStaticDirty(): void {
    this.staticPassesDirty = true;
    this.markRenderDirty(true);
  }

  private updateBuildPreview(sx: number, sy: number): void {
    const draft = this.activeDraft();
    const pack = this.pack;
    const layers = this.layers;
    if (!draft || !pack || !layers) {
      this.setBuildPreview(null);
      return;
    }
    if (draft.mode === "wall") {
      if (layers.tileMap.setHoveredWall(this.wallAtScreen(sx, sy))) this.markStaticDirty();
      this.setBuildPreview(null);
      return;
    }
    if (layers.tileMap.setHoveredWall(null)) this.markStaticDirty();
    const ground = this.camera.screenToGround(sx, sy);
    const tile = { gx: Math.floor(ground.gx), gz: Math.floor(ground.gz) };
    if (draft.mode === "tile") {
      const walkable = this.index.walkable.has(cellKey(tile.gx, tile.gz));
      const preview: BuildPlacementPreview = {
        assetId: draft.assetId,
        stationKind: draft.stationKind,
        mode: "tile",
        gx: tile.gx,
        gz: tile.gz,
        rot: 0,
        cells: [tile],
        valid: walkable,
        blockedReason: walkable ? null : "out_of_bounds",
        snappedProjectId: null,
        movingObjectId: null,
      };
      layers.ghost.show(preview, null, null);
      this.setBuildPreview(preview);
      return;
    }
    const item = resolveItemSpec(pack.furniture, draft.stationKind, draft.assetId);
    const moving = draft.movingObjectId ? this.index.objectsById.get(draft.movingObjectId) : undefined;
    const drawn = draft.stationKind === "rug_pod" ? this.drawnRug(tile, draft.rot) : null;
    const grab = draft.grabOffset;
    const anchorTile = grab ? { gx: tile.gx - grab.gx, gz: tile.gz - grab.gz } : tile;
    const corner = drawn ?? anchorTile;
    const draftMetadata: Record<string, unknown> = drawn
      ? { w: drawn.w, h: drawn.h }
      : (moving?.metadata ?? (draft.stationKind === "rug_pod" ? { ...draftRugFootprint(pack.furniture) } : {}));
    const cells = placementCells(pack.furniture, {
      kind: draft.stationKind,
      assetId: draft.assetId,
      gx: corner.gx,
      gz: corner.gz,
      rot: draft.rot,
      metadata: draftMetadata,
    });
    // Project Carpets lie under furniture: they neither block nor get blocked by it, only by other carpets.
    const occupancy =
      draft.stationKind === "rug_pod"
        ? this.carpetOccupancy(pack.furniture, draft.movingObjectId)
        : this.furnitureOccupancy(pack.furniture, draft.movingObjectId);
    const basePlacement = validatePlacement(cells, occupancy, this.index.walkable);
    const overlappingPod =
      this.podLayouts.find((p) => cells.some((c) => boundsContainTile(p.rug, c.gx + 0.5, c.gz + 0.5))) ?? null;
    const explicitPod = draft.projectId
      ? (this.podLayouts.find((p) => p.projectId === draft.projectId) ?? null)
      : null;
    // When placing specifically for a project (e.g. "Place a whiteboard" from Project A), never
    // silently rebind onto Project B's carpet: reject placements overlapping another project's carpet.
    const conflictsForeignProject =
      Boolean(draft.projectId) && overlappingPod !== null && overlappingPod.projectId !== draft.projectId;
    const dropsCarpetStation = (() => {
      if (draft.stationKind !== "rug_pod" || !moving) return false;
      const prevBounds = rugBounds(moving);
      const nextBounds = boundsOfCells(cells);
      if (!nextBounds) return false;
      const protectedCells = protectedCarpetStationCells(moving, prevBounds, this.index.objects, pack.furniture);
      return rugChangeDropsProtectedStations(prevBounds, nextBounds, protectedCells);
    })();
    const valid = basePlacement.valid && !conflictsForeignProject && !dropsCarpetStation;
    const blockedReason = conflictsForeignProject
      ? "occupied"
      : dropsCarpetStation
        ? "drops_station"
        : basePlacement.blockedReason;
    const adjacentWhiteboardPod =
      !draft.projectId && !overlappingPod && draft.stationKind === "guild_whiteboard"
        ? (() => {
            const nearby = this.podLayouts.filter((p) =>
              cells.some(
                (c) =>
                  c.gx + 0.5 >= p.rug.minGx - 1 &&
                  c.gx + 0.5 <= p.rug.maxGx + 1 &&
                  c.gz + 0.5 >= p.rug.minGz - 1 &&
                  c.gz + 0.5 <= p.rug.maxGz + 1,
              ),
            );
            return nearby.length === 1 ? nearby[0] : null;
          })()
        : null;
    const pod = draft.projectId ? explicitPod : (overlappingPod ?? adjacentWhiteboardPod);
    const preview: BuildPlacementPreview = {
      assetId: item?.id ?? draft.assetId,
      stationKind: draft.stationKind,
      gx: corner.gx,
      gz: corner.gz,
      rot: draft.rot,
      cells,
      valid,
      blockedReason,
      snappedProjectId: draft.projectId ?? pod?.projectId ?? null,
      movingObjectId: draft.movingObjectId,
      ...(drawn ? { rugSize: { w: drawn.w, h: drawn.h } } : {}),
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

  /** Build mode with nothing in hand: R turns the selected furniture where it stands, else the piece under the pointer. */
  private rotateHoveredObject(): void {
    const selected = this.buildActionsPinned && this.buildActionsObjectId ? this.index.objectsById.get(this.buildActionsObjectId) : undefined;
    if (selected && selected.kind !== "rug_pod") {
      this.turnObject(selected.id, 1);
      return;
    }
    const hit = this.lastPointer ? this.hitTestScreen(this.lastPointer.x, this.lastPointer.y) : null;
    const objectId = hit?.kind === "object" ? hit.objectId : this.buildActionsObjectId;
    if (objectId) this.turnObject(objectId, 1);
  }

  /**
   * Turns a placed piece where it stands, a quarter turn clockwise or a flip, keeping the footprint's
   * top corner: a flip covers the same tiles, and two quarter turns equal a flip. Returns whether it
   * fits; a blocked turn shows its footprint in red for a moment.
   */
  turnObject(objectId: ObjectId, quarterTurns: 1 | 2): boolean {
    const pack = this.pack;
    const obj = this.index.objectsById.get(objectId);
    if (!pack || !obj || obj.kind === "rug_pod") return false;
    const rot = normalizeRot(normalizeRot(obj.rot) + quarterTurns);
    const item = resolveItemSpec(pack.furniture, obj.kind, obj.assetId);
    const base = item ? baseFootprint(item) : { w: 1, h: 1 };
    const { gx, gz } = anchorTurnedInPlace(obj, base.w, base.h, obj.rot, rot);
    const cells = placementCells(pack.furniture, { kind: obj.kind, assetId: obj.assetId, gx, gz, rot, metadata: obj.metadata });
    const { valid, blockedReason } = validatePlacement(cells, this.furnitureOccupancy(pack.furniture, obj.id), this.index.walkable);
    const preview: BuildPlacementPreview = {
      assetId: obj.assetId,
      stationKind: obj.kind,
      gx,
      gz,
      rot,
      cells,
      valid,
      blockedReason,
      // A move keeps the piece's project.
      snappedProjectId: null,
      movingObjectId: obj.id,
    };
    if (valid) {
      this.endBlockedTurn();
      this.callbacks.onBuildPlace?.(preview);
    } else {
      this.flashBlockedTurn(preview, item);
    }
    return valid;
  }

  private primaryCarpetForProject(projectId: ProjectId): TownObject | null {
    const wsRugId = this.scene.snapshot?.projectWorkspaces?.find((ws) => ws.projectId === projectId)?.rugObjectId ?? null;
    if (wsRugId) {
      const exact = this.index.objectsById.get(wsRugId);
      if (exact && exact.kind === "rug_pod" && exact.projectId === projectId) return exact;
    }
    return this.index.objects.find((o) => o.kind === "rug_pod" && o.projectId === projectId) ?? null;
  }

  private rugResizeHitAt(ground: GridPoint, touch: boolean): CampusHitResult | null {
    const candidates: Array<{ bounds: GridBounds; data: { projectId: ProjectId; objectId: ObjectId } }> = [];
    for (const pod of this.podLayouts) {
      const carpet = this.primaryCarpetForProject(pod.projectId);
      if (!carpet) continue;
      candidates.push({
        bounds: rugBounds(carpet),
        data: { projectId: pod.projectId, objectId: carpet.id },
      });
    }
    const best = pickBestRugResizeHit(candidates, ground, touch);
    if (!best) return null;
    return {
      kind: "pod_rug",
      projectId: best.data.projectId,
      rugResize: { objectId: best.data.objectId, handleId: best.handle.id, edge: best.handle.edge },
    };
  }

  private activeMovingPodId(): ProjectId | null {
    if (this.rugResizeDrag) return this.rugResizeDrag.projectId;
    const draft = this.activeDraft();
    if (draft?.stationKind !== "rug_pod" || !draft.movingObjectId) return null;
    return this.index.objectsById.get(draft.movingObjectId)?.projectId ?? null;
  }

  private syncMovingPodVisual(): void {
    if (this.layers?.tileMap.setMovingPod(this.activeMovingPodId())) {
      this.staticPassesDirty = true;
    }
  }

  private setBuildRugHighlight(target: BuildRugHandleTarget | null): void {
    this.buildRugTarget = target;
    if (this.layers?.tileMap.setBuildRugHandleTarget(target)) {
      this.staticPassesDirty = true;
      this.markRenderDirty();
    }
  }

  private syncBuildRugHighlightFromHover(hit: CampusHitResult | null): void {
    if (!this.build.enabled || this.activeDraft() || this.rugResizeDrag) {
      this.setBuildRugHighlight(null);
      return;
    }
    if (hit?.kind === "pod_rug") {
      const carpet = hit.rugResize
        ? this.index.objectsById.get(hit.rugResize.objectId)
        : this.primaryCarpetForProject(hit.projectId);
      if (carpet && carpet.kind === "rug_pod" && carpet.projectId !== null) {
        this.setBuildRugHighlight({
          projectId: carpet.projectId,
          bounds: rugBounds(carpet),
          activeHandle: hit.rugResize?.handleId ?? null,
        });
        return;
      }
    }
    this.syncBuildRugHighlightFromActiveTarget();
  }

  private syncBuildRugHighlightFromActiveTarget(): void {
    if (!this.build.enabled || this.activeDraft() || this.rugResizeDrag) {
      this.setBuildRugHighlight(null);
      return;
    }
    const actionsObj = this.buildActionsObjectId ? this.index.objectsById.get(this.buildActionsObjectId) : undefined;
    if (actionsObj && actionsObj.kind === "rug_pod" && actionsObj.projectId !== null) {
      this.setBuildRugHighlight({
        projectId: actionsObj.projectId,
        bounds: rugBounds(actionsObj),
        activeHandle: null,
      });
      return;
    }
    this.setBuildRugHighlight(null);
  }

  private updateRugResizePreview(sx: number, sy: number): void {
    const drag = this.rugResizeDrag;
    const pack = this.pack;
    const layers = this.layers;
    if (!drag || !pack || !layers) return;
    const obj = this.index.objectsById.get(drag.objectId);
    if (!obj) return;
    const ground = this.camera.screenToGround(sx, sy);
    const bounds = computeResizedRugBounds(drag.startBounds, drag.edge, ground);
    const cells = cellsOfBounds(bounds);
    const basePlacement = validatePlacement(
      cells,
      this.carpetOccupancy(pack.furniture, drag.objectId),
      this.index.walkable,
    );
    const dropsStations = rugChangeDropsProtectedStations(drag.startBounds, bounds, drag.protectedCells);
    const valid = basePlacement.valid && !dropsStations;
    const blockedReason = dropsStations ? "drops_station" : basePlacement.blockedReason;
    const preview: BuildPlacementPreview = {
      assetId: obj.assetId,
      stationKind: "rug_pod",
      gx: bounds.minGx,
      gz: bounds.minGz,
      rot: 0,
      cells,
      valid,
      blockedReason,
      snappedProjectId: null,
      movingObjectId: drag.objectId,
      rugSize: { w: bounds.maxGx - bounds.minGx, h: bounds.maxGz - bounds.minGz },
    };
    layers.ghost.show(preview, null, null);
    this.setBuildPreview(preview);
  }

  private clearRugResizeDrag(): void {
    if (!this.rugResizeDrag) return;
    this.rugResizeDrag = null;
    this.syncMovingPodVisual();
  }

  private flashBlockedTurn(preview: BuildPlacementPreview, item: FurnitureItemSpec | null): void {
    const layers = this.layers;
    if (!layers || this.activeDraft()) return;
    layers.ghost.show(preview, item, null);
    if (this.blockedTurnTimer !== null) clearTimeout(this.blockedTurnTimer);
    if (this.coinWakeTimer !== null) clearTimeout(this.coinWakeTimer);
    this.coinWakeTimer = null;
    this.blockedTurnTimer = setTimeout(() => this.endBlockedTurn(), BLOCKED_TURN_FLASH_MS);
  }

  /** Clears a blocked turn's red footprint early (a turn that fits, leaving Build Mode). */
  private endBlockedTurn(): void {
    if (this.blockedTurnTimer === null) return;
    clearTimeout(this.blockedTurnTimer);
    this.blockedTurnTimer = null;
    if (!this.activeDraft()) this.layers?.ghost.hide();
  }

  /** Cells claimed by solid furniture. */
  private furnitureOccupancy(furniture: FurnitureManifest, excludeObjectId: ObjectId | null): Map<string, ObjectId> {
    return buildOccupancy(this.index.objects, furniture, excludeObjectId);
  }

  private setBuildPreview(preview: BuildPlacementPreview | null): void {
    // A blocked turn's red footprint stays its full time through scene updates.
    if (!preview && this.blockedTurnTimer === null) this.layers?.ghost.hide();
    const before = JSON.stringify(this.buildPreview);
    this.buildPreview = preview;
    if (JSON.stringify(preview) !== before) this.callbacks.onBuildPreviewChange?.(preview);
  }

  // ── renderer status & context loss ───────────────────────────────────────

  private setStatus(status: RendererStatus): void {
    if (status === this.status) return;
    this.status = status;
    if (status !== "ready") {
      this.camera.clearHeldKeys();
      this.cancelAllDrags();
    }
    this.callbacks.onRendererStatusChange?.(status);
  }

  /** Single entry point to `"ready"`: the frame loop resumes rendering and overlays are positioned (P1 #6). */
  private enterReadyState(): void {
    if (this.destroyed || this.contextLost || !this.renderer || !this.layers) return;
    this.lastFrameMs = null;
    this.setStatus("ready");
    this.updateWorldMatrices(this.layers);
    this.pushOverlayFrame();
  }

  private attachContextHandlers(canvas: HTMLCanvasElement): () => void {
    const onLost = (event: Event): void => {
      event.preventDefault();
      if (this.destroyed) return;
      this.contextGen += 1;
      this.contextLost = true;
      this.needsContextRestore = true;
      this.clearHoverState();
      this.input?.cancel();
      this.cancelExternalDrag();
      this.setStatus("context_lost");
    };
    const onRestored = (): void => {
      if (this.destroyed) return;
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
   * Resume after `webglcontextrestored` for loss generation `gen`. Three.js re-initialises its GL
   * state on that event and lazily re-uploads every geometry and texture (their images stay CPU-side)
   * on the next render; a stale restore (newer loss, or engine destroyed) publishes nothing.
   */
  private async restoreAfterContextLoss(gen: number): Promise<void> {
    if (this.destroyed || gen !== this.contextGen) return;
    this.setStatus("restoring");
    // Still loading: keep `needsContextRestore = true` so `mount()` finishes recovery once layers exist.
    if (!this.layers) {
      this.contextLost = false;
      return;
    }
    await new Promise<void>((resolve) => requestAnimationFrame(() => resolve()));
    if (this.destroyed || gen !== this.contextGen) return;
    this.contextLost = false;
    this.needsContextRestore = false;
    this.applyScene();
    this.enterReadyState();
  }
}
