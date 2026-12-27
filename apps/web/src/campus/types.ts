/**
 * Campus engine public types.
 *
 * Domain/runtime DTOs (`CampusSnapshot`, `TownObject`, `SeatRuntimeSnapshot`, …) come exclusively
 * from `@acr/shared-types`; this module only declares scene I/O contracts and the typed shape of the
 * art-pack JSON manifests (`rigs.json`, `furniture.json`).
 */
import type {
  AxialRotation,
  CampusSnapshot,
  CollaborationMode,
  GridCoord,
  HarnessKind,
  ObjectId,
  PresetId,
  ProjectId,
  QuotaConfidence,
  SeatId,
  StationKind,
} from "@acr/shared-types";

import type { FourLedgersSnapshot } from "../services";
import type { SeatCampusAction } from "./agentActions";
import type { MintCardSeat } from "./coins/mintCard";
import type { FurnitureActionId } from "./functionalFurniture";
import type { RugResizeEdge, RugResizeHandleId } from "./rugResize";

export type { GuildTheme, LightingMood } from "../ui";

// ─────────────────────────────────────────────────────────────────────────────
// Geometry primitives
// ─────────────────────────────────────────────────────────────────────────────

export interface Vec2 {
  x: number;
  y: number;
}

/**
 * 3D world point (Three.js scene units): `x = gx`, `z = gz` (one unit per floor tile), `y` up.
 * Screen-space and iso-world APIs keep using `Vec2`.
 */
export interface Vec3 {
  x: number;
  y: number;
  z: number;
}

/** Continuous (fractional) grid point; `GridCoord` is reserved for integer tiles. */
export interface GridPoint {
  gx: number;
  gz: number;
}

export interface WorldRect {
  x: number;
  y: number;
  width: number;
  height: number;
}

/** Inclusive-exclusive integer tile bounds `[minGx, maxGx) × [minGz, maxGz)`. */
export interface GridBounds {
  minGx: number;
  minGz: number;
  maxGx: number;
  maxGz: number;
}

export interface ViewportSize {
  width: number;
  height: number;
}

// ─────────────────────────────────────────────────────────────────────────────
// rigs.json
// ─────────────────────────────────────────────────────────────────────────────

export type RigBone = "pelvis" | "torso" | "neck";
export type RigView = "front" | "back";

/**
 * Live2D-lite CPU mesh deformer family of a part:
 * - `hair` / `tail` / `wing`: a bending chain from `root` along `axis` (travelling wave, S-curve, flex),
 * - `cloth`: torso skirt-hem flutter below `root.y` plus chest breathing inside `band`,
 * - `knee` / `elbow`: a 2-bone joint at `root` folding everything past it along `axis`.
 */
export type RigDeformKind = "hair" | "tail" | "wing" | "cloth" | "knee" | "elbow";

export interface RigDeformSpec {
  kind: RigDeformKind;
  /** Chain root / joint / hem start in the part's normalized texture space (0..1, y-down). */
  root: Vec2;
  /** Unit direction from `root` toward the free end, in texture px (normalized by the parser). */
  axis: Vec2;
  /** Grid subdivisions across (`x`) and down (`y`) the texture (each 1..32). */
  segments: { x: number; y: number };
  /** 0..1 resistance to bending: every deformer amplitude scales by `1 - stiffness`. */
  stiffness: number;
  /** Bend weight falloff exponent along the axis (`v^1.5` for back hair). */
  weightPower: number;
  /** Joint crease half-width as a fraction of the axis length (knee / elbow). */
  blend: number;
  /** Normalized texture `v` range breathing with the chest (`cloth` only). */
  band: { from: number; to: number } | null;
}

export interface RigPartSpec {
  file: string;
  /** Alternate texture used when facing left in Front-3/4 (Gemini heterochromia). */
  leftFile: string | null;
  width: number;
  height: number;
  /** Skeleton bone the part rides on (for socketed parts: the bone of `parentPart`). */
  parent: RigBone;
  /** Parent part in the same view (hand sockets: `"armNear"`), or `null` for bone-mounted parts. */
  parentPart: string | null;
  /** Attachment point on `parentPart` in its normalized texture space (0..1, y-down). */
  socket: Vec2 | null;
  /** 0..1 share of the parent part's own swing (and joint flex) a socketed part inherits. */
  followRotation: number;
  scale: number;
  pivot: Vec2;
  offset: Vec2;
  farTint: boolean;
  /** Hide the part when the walk blend weight exceeds this value (Claude's book). */
  hideWhenWalkWeightGt: number | null;
  /** Arms only: relaxed shoulder angle (deg) of this art (`null` = engine default). */
  restDeg: number | null;
  /** Arms only: relaxed elbow turn (deg, positive unbends a forearm drawn forward) of this art. */
  restBendDeg: number | null;
  /** Arms only: added to the arm while it works or plays (deg, positive keeps the hand further below the chin). */
  workDeg: number | null;
  /** Optional subdivided-mesh deformer (absent = rigid quad). */
  deform: RigDeformSpec | null;
}

/**
 * Per-character light sample (`LightingRig.sampleCharacterLight` -> `RigAnimator.applyLighting`):
 * the theme x mood grade plus a rim light aimed at the nearest lamp / neon glow. Multiplies and the
 * rim colour are linear-light; `shadowSrgb*` is the display-space tint the far limbs lean toward.
 */
export interface CharacterLightSample {
  ambientR: number;
  ambientG: number;
  ambientB: number;
  saturation: number;
  shadowR: number;
  shadowG: number;
  shadowB: number;
  shadowStrength: number;
  shadowSrgbR: number;
  shadowSrgbG: number;
  shadowSrgbB: number;
  /** Additive rim colour, pre-scaled by its strength (0 = no rim). */
  rimR: number;
  rimG: number;
  rimB: number;
  /** Screen-space unit direction (x right, y up) from the character toward the light. */
  rimDirX: number;
  rimDirY: number;
  /** 0..1 pull of the far-limb tint toward the theme shadow tint. */
  farTintMix: number;
}

export function createNeutralLightSample(): CharacterLightSample {
  return {
    ambientR: 1,
    ambientG: 1,
    ambientB: 1,
    saturation: 1,
    shadowR: 1,
    shadowG: 1,
    shadowB: 1,
    shadowStrength: 0,
    shadowSrgbR: 0.15,
    shadowSrgbG: 0.11,
    shadowSrgbB: 0.27,
    rimR: 0,
    rimG: 0,
    rimB: 0,
    rimDirX: -0.6,
    rimDirY: 0.8,
    farTintMix: 0,
  };
}

/** Seeded idle gestures a character performs while standing around (sleep nods are scheduled separately). */
export type RigGestureKind = "glance" | "stretch" | "weightShift" | "tailFlick" | "yawn";

/** Per-character motion personality (`rigs.json -> characters.<id>.personality`, every field optional). */
export interface RigPersonalitySpec {
  /** Idle tempo multiplier (breathing rate, sway, gesture frequency). */
  tempo: number;
  /** Breathing period multiplier (> 1 = calmer, slower breaths). */
  breathScale: number;
  /** Hop / bounce height multiplier. */
  bounce: number;
  /** Typing / writing hand speed multiplier. */
  typingRate: number;
  /** Tail S-wave frequency (Hz), amplitude (deg) and waves along the tail. */
  tailWaveHz: number;
  tailWaveDeg: number;
  tailWaveK: number;
  /** Tail inertia: > 1 = heavier, lower-frequency spring response. */
  tailMass: number;
  /** Extra idle head-tilt amplitude (deg). */
  headTiltDeg: number;
  /** Reading page-turn period (s). */
  pageTurnS: number;
  /** Mean seconds between idle gestures. */
  gestureEveryS: number;
  /** Mean seconds between slow wing stretches (0 = never). */
  wingStretchEveryS: number;
  /** Standing posture offset (deg; negative = chest up, poised and upright). */
  postureDeg: number;
  /** Relative idle gesture weights. */
  gestures: Readonly<Record<RigGestureKind, number>>;
}

/** Phase 4 eye-patch expressions layered over the head art. */
export type RigExpressionKey = "blink" | "sleep" | "happy" | "alert" | "focused";

export interface RigRect {
  x: number;
  y: number;
  w: number;
  h: number;
}

export interface RigExpressionOverlaySpec {
  /** Pack-relative WebP of the eye patch. */
  src: string;
  /** Placement rect in the head texture (px, y-down). */
  rect: RigRect;
  /** Patch for the left-facing head art (Gemini `head_left`), with its own rect. */
  leftSrc: string | null;
  leftRect: RigRect | null;
  /** Extra nudge in head texture px. */
  offset: Vec2;
}

export type RigExpressionMap = Readonly<Partial<Record<RigExpressionKey, RigExpressionOverlaySpec>>>;

/**
 * Optional arm art variants: back-view arms, the open-palm near arm, overhead arms for each view, and
 * the near arm bent to the mouth.
 */
export type RigArmVariantKey =
  | "backArmNear"
  | "backArmFar"
  | "openArmNear"
  | "raisedArmNear"
  | "raisedArmFar"
  | "raisedBackArmNear"
  | "raisedBackArmFar"
  | "mouthArm"
  | "sipArm"
  | "holdArm";

export interface RigArmVariantSpec {
  file: string;
  width: number;
  height: number;
  pivot: Vec2;
  /** Override of the base arm's part scale (`null` = keep). */
  scale: number | null;
  /**
   * Shoulder angle (deg, canvas sense) of the fully raised pose. `openArmNear`: negative = forward and up,
   * so the palm lifts in front of the chest clear of the face. Overhead and mouth art: the turn applied to
   * the drawn pose (`null` = engine default).
   */
  raiseDeg: number | null;
  /** Shoulder offset override (`null` = the base arm's offset). */
  offset: Vec2 | null;
  /**
   * Hand centre (normalized texture px). `mouthArm`: where a held cup goes. The cup arms (`holdArm`, `sipArm`) draw
   * their own cup beyond the fingers; there it marks the hand on the handle.
   */
  hand: Vec2 | null;
  /**
   * Part of the near arm's art that draws in front of the head: `mouthArm` and the cup arms right of this x,
   * `raisedArmNear` above this y (normalized). The rest stays under the hair, so the shoulder joins the body.
   */
  frontFrom: number | null;
  /** Front-view lifted art: draw the whole arm in front of the head (ignored when `frontFrom` splits it). */
  inFront: boolean;
}

export type RigArmVariantMap = Readonly<Partial<Record<RigArmVariantKey, RigArmVariantSpec>>>;

export interface RigViewSpec {
  zOrder: readonly string[];
  parts: Readonly<Record<string, RigPartSpec>>;
}

export interface RigDragSpec {
  file: string;
  width: number;
  height: number;
  scale: number;
  pivot: Vec2;
  offsetY: number;
}

export interface IrisSpec {
  color: string;
  hueDeg: number;
}

export interface HeterochromiaSpec {
  enabled: boolean;
  swapHeadKeyWhenFacingLeft: boolean;
  rightFacingHeadKey: string | null;
  leftFacingHeadKey: string | null;
  viewerLeftIris: IrisSpec | null;
  viewerRightIris: IrisSpec | null;
}

export interface RigCharacterSpec {
  id: string;
  name: string;
  family: string;
  badge: string;
  accentColor: string;
  portrait: string;
  headH: number;
  legLen: number;
  hipY: number;
  torsoPivotY: number;
  neckOffset: Vec2;
  heterochromia: HeterochromiaSpec;
  drag: RigDragSpec;
  front: RigViewSpec;
  back: RigViewSpec;
  personality: RigPersonalitySpec;
  /** Eye-patch overlays (empty until the Phase 4 sprites land). */
  expressions: RigExpressionMap;
  /** Arm art variants (empty until the Phase 4 sprites land). */
  armVariants: RigArmVariantMap;
}

/** `[t, value]` keyframes over one normalized cycle. */
export type CurveKeyframes = ReadonlyArray<readonly [number, number]>;

export interface SpringSpec {
  freqHz: number;
  zeta: number;
}

export interface SeatedAdjustment {
  legRotDeg: number;
  legScaleY: number;
  legShiftX: number;
  /** Knee fold (deg) applied by `knee` deformers while seated (0 = stiff plank legs). */
  kneeFoldDeg: number;
}

export interface RigKinematics {
  fixedSpringHz: number;
  walkCurves: {
    pyCurve: CurveKeyframes;
    squashCurve: CurveKeyframes;
    legCurveDeg: CurveKeyframes;
  };
  springs: {
    hair: SpringSpec;
    tail: SpringSpec;
    wing: SpringSpec;
  };
  farLimbTint: {
    rgba: string;
    hex: string;
    alpha: number;
  };
  scales: {
    lead: number;
    subagent: number;
  };
  seatedAdjustments: {
    front: SeatedAdjustment;
    back: SeatedAdjustment;
  };
}

export interface RigManifest {
  schemaVersion: string;
  packId: string;
  visualStyle: string;
  kinematics: RigKinematics;
  characters: Readonly<Record<string, RigCharacterSpec>>;
}

// ─────────────────────────────────────────────────────────────────────────────
// furniture.json
// ─────────────────────────────────────────────────────────────────────────────

export type LayerName = "floor" | "rug" | "wall" | "back" | "seat" | "character" | "front" | "bubble";
export type LayerOrderMap = Readonly<Record<LayerName, number>>;

export type RotationKey = "0" | "1" | "2" | "3";

export interface FurnitureProjection {
  kind: string;
  tileWidthPx: number;
  tileHeightPx: number;
  depthSortKey: readonly string[];
  layerOrder: LayerOrderMap;
  proceduralShadow: {
    enabled: boolean;
    color: string;
    alpha: number;
  };
}

export interface TileAnchorOffset {
  dx: number;
  dz: number;
}

export interface VerticalStrip {
  stripIndex: number;
  x: number;
  y: number;
  width: number;
  height: number;
  tileAnchor: TileAnchorOffset;
  depthBias: number;
}

export interface FootprintSpec {
  w: number;
  h: number;
}

export type TileKind = "floor" | "rug" | "wall";
export type WallSide = "nw" | "ne";

export interface TileSpec {
  id: string;
  name: string;
  kind: TileKind;
  side: WallSide | null;
  file: string;
  size: readonly [number, number];
  footprint: FootprintSpec;
  anchor: { px: number; py: number };
  verticalStrips: readonly VerticalStrip[];
}

export interface FurnitureLayerSpec {
  /** Optional companion texture sharing the chair backrest canvas and pivot. */
  seatBaseFile?: string;
  file: string;
  width: number;
  height: number;
  verticalStrips: readonly VerticalStrip[];
  pivot: { px: number; py: number };
  offset: { dx: number; dy: number };
  depthOffset: number;
}

/** Screen compass direction of an authored station view (`0=SE, 1=SW, 2=NW, 3=NE`). */
export type FurnitureDirection = "SE" | "SW" | "NW" | "NE";

/**
 * Chair vs. seated character: a back-3/4 sitter (SE/SW) is covered by the chair backrest; a
 * front-3/4 sitter (NW/NE) leans against a chair drawn behind them.
 */
export type ChairDrawOrder = "in_front_of_character" | "behind_character";

export interface SitFacingSpec {
  dir: FurnitureDirection;
  isBack: boolean;
  facing: 1 | -1;
}

/** One authored axial direction of a rotatable station (`furniture.json → items.*.rotations`). */
export interface FurnitureRotationSpec {
  dir: FurnitureDirection;
  /** Mirror the station body when reusing another view. Chair orientation follows the sitter. */
  flipX: boolean;
  footprint: FootprintSpec;
  /** Station body; its strip `tileAnchor`s are already oriented for this rotation. */
  frontLayer: FurnitureLayerSpec;
  /** Chair art (`chair_back_se` for SE/SW, `chair_front_nw` for NW/NE). */
  backLayer: FurnitureLayerSpec | null;
  chairDrawOrder: ChairDrawOrder | null;
  /** Seat (character feet) offset from the anchor-tile centre, in grid units. */
  seatAnchorGrid: TileAnchorOffset | null;
  sitOffsetPx: { dx: number; dy: number } | null;
  sitFacing: SitFacingSpec | null;
}

export interface FurnitureItemSpec {
  id: string;
  name: string;
  category: "station" | "prop";
  /** Pack-local station label (`code`, `browser`, …): not the shared-types `StationKind`. */
  stationKind: string | null;
  footprint: FootprintSpec;
  footprintsByRotation: Readonly<Record<RotationKey, FootprintSpec>>;
  layers: {
    back: FurnitureLayerSpec | null;
    front: FurnitureLayerSpec | null;
  };
  shadow: { rx: number; ry: number; offsetY: number };
  /** Grid-locked 4-direction art; `null` for non-rotatable props, which render from `layers`. */
  rotations: Readonly<Record<RotationKey, FurnitureRotationSpec>> | null;
}

export interface FurnitureManifest {
  schemaVersion: string;
  packId: string;
  projection: FurnitureProjection;
  tiles: Readonly<Record<string, TileSpec>>;
  items: Readonly<Record<string, FurnitureItemSpec>>;
}

// ─────────────────────────────────────────────────────────────────────────────
// Scene input
// ─────────────────────────────────────────────────────────────────────────────

export interface SubagentRef {
  parentSeatId: SeatId;
  childId: string;
}

export interface CampusSelection {
  seatId: SeatId | null;
  objectId: ObjectId | null;
  subagent: SubagentRef | null;
}

export const EMPTY_CAMPUS_SELECTION: CampusSelection = Object.freeze({
  seatId: null,
  objectId: null,
  subagent: null,
});

/** Optional UI-supplied activity text for a seat's speech bubble (CJK safe). */
export interface SeatActivityHint {
  text: string;
  toolLabel?: string | null;
  /** Multi-line hover mini-preview (Browser/CUA bay, station output…). */
  previewLines?: readonly string[];
  /** Set when the character herself says this; `accent` is her own colour. */
  speech?: { accent: string | null };
  /** The text is the summary of what the agent is thinking about. */
  thinking?: boolean;
}

export interface CampusSceneState {
  snapshot: CampusSnapshot | null;
  ledgers?: FourLedgersSnapshot | null;
  selection: CampusSelection;
  activityHints: Readonly<Record<SeatId, SeatActivityHint>>;
}

// ─────────────────────────────────────────────────────────────────────────────
// Build mode
// ─────────────────────────────────────────────────────────────────────────────

export type BuildDraftMode = "object" | "tile" | "wall";

export interface BuildPlacementDraft {
  /** `furniture.json` item id (or floor tile id when `mode === "tile"`). */
  assetId: string;
  stationKind: StationKind;
  rot: AxialRotation;
  /** Set when relocating an existing object instead of placing a new one. */
  movingObjectId: ObjectId | null;
  /**
   * Tile offset from the object's `(gx, gz)` anchor to the grabbed tile when picking up an existing
   * multi-grid piece or carpet, so the piece stays under the pointer instead of jumping to its anchor.
   */
  grabOffset?: GridCoord;
  /** Optional target project to bind when placing (e.g. "Place a whiteboard" from a project's tab). */
  projectId?: ProjectId | null;
  /**
   * `"object"` (default) places/moves furniture or carpets; `"tile"` paints walkable floor tiles;
   * `"wall"` restyles the clicked back-wall segment with `assetId` (a wall style).
   */
  mode?: BuildDraftMode;
}

export interface BuildModeState {
  enabled: boolean;
  draft: BuildPlacementDraft | null;
}

export type BuildBlockedReason = "occupied" | "out_of_bounds" | "drops_station";

export interface BuildPlacementPreview {
  assetId: string;
  stationKind: StationKind;
  gx: number;
  gz: number;
  rot: AxialRotation;
  cells: readonly GridCoord[];
  valid: boolean;
  blockedReason: BuildBlockedReason | null;
  /** Project Pod whose rug the placement snaps into (null = shared campus). */
  snappedProjectId: ProjectId | null;
  movingObjectId: ObjectId | null;
  /** `"tile"` when painting a floor tile brush instead of placing an object. */
  mode?: BuildDraftMode;
  /** Set when a Project Carpet was drawn by dragging: its new rot-0 size (a move then resizes it). */
  rugSize?: { w: number; h: number };
}

// ─────────────────────────────────────────────────────────────────────────────
// Inter-agent choreography
// ─────────────────────────────────────────────────────────────────────────────

export type MentionOrigin =
  | { kind: "seat"; seatId: SeatId }
  /** Canvas-local CSS pixel position (e.g. the composer caret). */
  | { kind: "screen"; x: number; y: number };

export interface MentionSpotlightTarget {
  seatId: SeatId;
  origin: MentionOrigin | null;
}

export type AgentExchangeStyle = "peer_link" | "paper_airplane";

export interface PaperAirplaneFlight {
  id: string;
  fromSeatId: SeatId;
  toSeatId: SeatId;
  style: AgentExchangeStyle;
  distanceTiles: number;
  durationS: number;
  elapsedS: number;
}

// ─────────────────────────────────────────────────────────────────────────────
// Camera
// ─────────────────────────────────────────────────────────────────────────────

export interface CameraBookmark {
  id: string;
  label: string | null;
  /** Orbit target in iso world px (`gridToWorld` of the focused floor point). */
  centerX: number;
  centerY: number;
  zoom: number;
  /** Orbit yaw around the vertical axis (radians, `π/4` = classic south-east 3/4 view). */
  yawRad: number;
  /** Orbit elevation above the floor plane (radians). */
  pitchRad: number;
}

export interface CameraViewState {
  /** Orbit target in iso world px (`gridToWorld` of the focused floor point). */
  centerX: number;
  centerY: number;
  zoom: number;
  viewportWidth: number;
  viewportHeight: number;
  yawRad: number;
  pitchRad: number;
}

export type MinimapStatusTone = "rose" | "sky" | "mint" | "lavender" | "idle";

export interface MinimapRug {
  id: string;
  gx: number;
  gz: number;
  w: number;
  h: number;
  color: string;
}

export interface MinimapMarker {
  id: string;
  kind: "seat" | "object";
  gx: number;
  gz: number;
  color: string;
  selected: boolean;
  statusTone?: MinimapStatusTone;
  pulsing?: boolean;
}

export interface MinimapState {
  gridBounds: GridBounds;
  /** Visible viewport corners projected onto the floor plane (TL, TR, BR, BL). */
  viewportCorners: readonly [GridPoint, GridPoint, GridPoint, GridPoint];
  zoom: number;
  markers: readonly MinimapMarker[];
  /** Live Project Carpet rectangles on the floor plane. */
  rugs: readonly MinimapRug[];
}

// ─────────────────────────────────────────────────────────────────────────────
// Hit testing, drag & drop
// ─────────────────────────────────────────────────────────────────────────────

export type CampusHitResult =
  | { kind: "seat"; seatId: SeatId }
  | { kind: "subagent"; parentSeatId: SeatId; childId: string }
  | { kind: "object"; objectId: ObjectId }
  | {
      kind: "pod_rug";
      projectId: ProjectId;
      /** Build Mode only: set when the pointer hits a corner/edge resize handle of the carpet. */
      rugResize?: { objectId: ObjectId; handleId: RugResizeHandleId; edge: RugResizeEdge };
    }
  | { kind: "tile"; gx: number; gz: number };

/** Payload dragged in from the bottom CrossPet dock. */
export interface ExternalDragPayload {
  seatId: SeatId | null;
  presetId: PresetId | null;
  /** `canonicalModelFamily` / model slug, resolved onto a rig family. */
  family: string;
  displayName: string;
}

export type CharacterDragSource =
  | { kind: "campus"; seatId: SeatId }
  | { kind: "dock"; payload: ExternalDragPayload };

export type CampusDropTarget =
  | { kind: "station"; objectId: ObjectId; compatible: boolean }
  | { kind: "floor"; gx: number; gz: number; projectId?: ProjectId | null }
  | { kind: "none" };

export interface CharacterDropResult {
  source: CharacterDragSource;
  target: CampusDropTarget;
}

// ─────────────────────────────────────────────────────────────────────────────
// DOM overlay projection
// ─────────────────────────────────────────────────────────────────────────────

export type OverlayStateTone = "sleeping" | "ready" | "working" | "alert";

interface OverlayItemBase {
  /** Stable key; also the position-frame key. */
  key: string;
}

/** Items anchored to a seated character. */
interface SeatOverlayItemBase extends OverlayItemBase {
  seatId: SeatId;
}

export interface NameplateQuotaStat {
  bucket: string;
  remainingPct: number | null;
  resetsAt: string | null;
  observedAt: string | null;
  confidence: QuotaConfidence;
}

export interface NameplateQuotaRow {
  key: string;
  bucket: string;
  /** Remaining quota ratio in `0..1`, or `null` when unavailable/unreported. */
  remaining: number | null;
  resetsAt: string | null;
  confidence: QuotaConfidence;
}

export interface NameplateContextStat {
  used: number;
  limit: number;
  fillPct: number;
}

export interface NameplateUsageStat {
  tokens: number;
  costUsd: number | null;
}

export interface NameplateHoverStats {
  modelSlug: string;
  paused: boolean;
  /** ISO timestamp of the current activity / approval / runtime update for live elapsed display. */
  sinceIso: string | null;
  activeSummary: string | null;
  quota: NameplateQuotaStat | null;
  quotaRows?: readonly NameplateQuotaRow[];
  context: NameplateContextStat | null;
  usage: NameplateUsageStat | null;
  subagentCount: number;
}

export interface NameplateOverlayItem extends SeatOverlayItemBase {
  kind: "nameplate";
  displayName: string;
  isLead: boolean;
  harness: HarnessKind;
  podShapeGlyph: string | null;
  podAccentColor: string | null;
  stateTone: OverlayStateTone;
  selected: boolean;
  hovered: boolean;
  hoverStats: NameplateHoverStats | null;
}

export interface BubbleOverlayItem extends SeatOverlayItemBase {
  kind: "bubble";
  text: string;
  toolLabel: string | null;
  stationKind: StationKind | null;
  objectId: ObjectId | null;
  previewLines: readonly string[];
  /** The character's own words (`null` for activity text). */
  speech: { accent: string | null } | null;
  /** The text summarizes what the agent is thinking about. */
  thinking: boolean;
}

export interface ApprovalSealOverlayItem extends SeatOverlayItemBase {
  kind: "approval_seal";
  count: number;
  displayName: string;
}

export interface UnreadBadgeOverlayItem extends SeatOverlayItemBase {
  kind: "unread_badge";
  count: number;
  displayName: string;
}

export interface EdgeArrowOverlayItem extends SeatOverlayItemBase {
  kind: "edge_arrow";
  displayName: string;
  family: string;
}

export interface SubagentBadgeOverlayItem extends SeatOverlayItemBase {
  kind: "subagent_badge";
  childId: string;
  nickname: string;
  roleLabel: string;
  pendingApprovalCount: number;
  selected: boolean;
  isIdle?: boolean;
}

/** Compact seated-agent summary shown inside the Project Carpet hover dossier card. */
export interface ProjectTagSeatSummary {
  seatId: SeatId;
  displayName: string;
  stateTone: OverlayStateTone;
}

/** Floating multi-line dossier card over the hovered Project Carpet (click → Project Showcase). */
export interface ProjectTagOverlayItem extends OverlayItemBase {
  kind: "project_tag";
  projectId: ProjectId;
  name: string;
  shapeGlyph: string;
  accentColor: string;
  collaborationMode: CollaborationMode;
  gitBranch: string | null;
  /** `null` when host repository telemetry is unavailable (e.g. Companion summary). */
  activeWorktreeCount: number | null;
  /** Safe folder basename on desktop; `null` on Companion or when no repository is bound. */
  repoBasename: string | null;
  totalSeatCount: number;
  /** `null` when live transport/activity state is unavailable (e.g. Companion summary transport). */
  activeSeatCount: number | null;
  seatSummaries: readonly ProjectTagSeatSummary[];
  /** `null` when workspace summary telemetry is unavailable (e.g. Companion summary). */
  openQuestCount: number | null;
  pendingApprovalCount: number;
  /** `null` when workspace usage summary is unavailable. */
  spendTodayUsd: number | null;
  /** `null` when workspace usage summary is unavailable. */
  turnsThisHour: number | null;
}

/** Label under a hovered Quest Bell: the project of the carpet it stands on (`null` on bare floor). */
export interface BellTagOverlayItem extends OverlayItemBase {
  kind: "bell_tag";
  objectId: ObjectId;
  project: { name: string; accentColor: string; shapeGlyph: string } | null;
}

/** Label under hovered functional decor: what clicking it opens. */
export interface FurnitureTipOverlayItem extends OverlayItemBase {
  kind: "furniture_tip";
  objectId: ObjectId;
  action: FurnitureActionId;
}

/** Quick actions over the furniture under the pointer in Build Mode. */
export interface BuildActionsOverlayItem extends OverlayItemBase {
  kind: "build_actions";
  objectId: ObjectId;
  /** Project anchors go to storage instead of being removed. */
  sendsToStorage: boolean;
  /** True when targeting a Project Carpet (`rug_pod`): omits Rotate/Flip actions (drag edges to resize). */
  isCarpet?: boolean;
  /** False for protected infrastructure (the Coin Mint): it moves and turns, but has no remove action. */
  canRemove: boolean;
}

/** Gold coin bubble above the Coin Mint once 300 coins wait (click to collect). */
export interface CoinBubbleOverlayItem extends OverlayItemBase {
  kind: "coin_bubble";
  objectId: ObjectId;
}

/** Card under the hovered Coin Mint (or its bubble): coins waiting and who minted them. */
export interface MintTipOverlayItem extends OverlayItemBase {
  kind: "mint_tip";
  objectId: ObjectId;
  /** The room's seats, so the card can name and draw whoever the coins belong to. */
  seats: MintCardSeat[];
}

/** Small floating screen above an arcade machine with a match (or a short cancelled note). */
export interface ArcadeScreenOverlayItem extends OverlayItemBase {
  kind: "arcade_screen";
  objectId: ObjectId;
  cancelled: boolean;
}

/** Tip under a hovered arcade machine: its best score, and that a click shows the best five. */
export interface ArcadeTipOverlayItem extends OverlayItemBase {
  kind: "arcade_tip";
  objectId: ObjectId;
}

export type ProjectedOverlayItem =
  | CoinBubbleOverlayItem
  | MintTipOverlayItem
  | ArcadeScreenOverlayItem
  | ArcadeTipOverlayItem
  | NameplateOverlayItem
  | BubbleOverlayItem
  | ApprovalSealOverlayItem
  | UnreadBadgeOverlayItem
  | EdgeArrowOverlayItem
  | SubagentBadgeOverlayItem
  | ProjectTagOverlayItem
  | BellTagOverlayItem
  | FurnitureTipOverlayItem
  | BuildActionsOverlayItem;

export type OverlayItemKind = ProjectedOverlayItem["kind"];

/** Per-frame CSS-pixel anchor for one overlay item (canvas-local). */
export interface OverlayAnchor {
  x: number;
  y: number;
  visible: boolean;
  /** Edge-arrow pointing angle (radians, 0 = right). */
  angleRad: number;
  /** Shared horizontal max-width bound (CSS px, 0 = unconstrained) for clamped bubbles & project cards. */
  maxWidth: number;
  /** Horizontal offset (CSS px) from bubble center back toward the speaker's true head x. */
  tailOffsetX: number;
}

// ─────────────────────────────────────────────────────────────────────────────
// Callbacks & commands
// ─────────────────────────────────────────────────────────────────────────────

export type RendererStatus = "booting" | "ready" | "context_lost" | "restoring" | "failed";

export interface CampusActionCallbacks {
  onSelectSeat?: (seatId: SeatId | null) => void;
  onSeatContextMenu?: (seatId: SeatId, clientX: number, clientY: number) => void;
  onSelectObject?: (objectId: ObjectId | null) => void;
  onSelectSubagent?: (parentSeatId: SeatId, childId: string) => void;
  onOpenApprovals?: (seatId: SeatId) => void;
  onInspectStation?: (objectId: ObjectId) => void;
  onOpenProjectTalk?: (projectId: ProjectId) => void;
  /** A Project Carpet (or its floating tag) was right-clicked outside Build Mode. */
  onProjectContextMenu?: (projectId: ProjectId, clientX: number, clientY: number) => void;
  onOpenProjectShowcase?: (projectId: ProjectId) => void;
  onCharacterDrop?: (drop: CharacterDropResult) => void;
  /** Invoked when a seat reaches its requested `world_move_to` errand destination. */
  onSeatErrandArrived?: (seatId: SeatId) => void;
  onBuildPreviewChange?: (preview: BuildPlacementPreview | null) => void;
  onBuildPlace?: (preview: BuildPlacementPreview) => void;
  /** The Build Mode wall brush clicked a back-wall segment. */
  onBuildWall?: (side: WallSide, slot: number, style: string) => void;
  /** Build Mode: an existing object was clicked to be picked up / moved. */
  onBuildPickUp?: (objectId: ObjectId, grabOffset?: GridCoord) => void;
  /** Remove a placed object (project anchors go to storage). */
  onBuildRemove?: (objectId: ObjectId) => void;
  onBuildRotate?: () => void;
  onBuildCancel?: () => void;
  onHoverChange?: (hit: CampusHitResult | null) => void;
  onCameraChange?: (view: CameraViewState) => void;
  onRendererStatusChange?: (status: RendererStatus) => void;
  /** The Coin Mint was clicked outside Build Mode (collect its tray). */
  onCollectMint?: (objectId: ObjectId) => void;
  /** An arcade machine was clicked outside Build Mode (open its larger view or best scores). */
  onOpenArcade?: (objectId: ObjectId) => void;
}

export type CampusEngineCommand =
  | { kind: "focus_seat"; seatId: SeatId; rightInsetPx?: number }
  | { kind: "focus_world_point"; wx: number; wy: number; rightInsetPx?: number }
  | { kind: "zoom_by"; steps: number }
  | { kind: "reset_camera" }
  | { kind: "save_bookmark"; id: string; label?: string | null }
  | { kind: "go_to_bookmark"; id: string }
  | { kind: "launch_paper_airplane"; fromSeatId: SeatId; toSeatId: SeatId }
  | { kind: "trigger_celebration"; seatId: SeatId }
  | { kind: "seat_action"; action: SeatCampusAction }
  | { kind: "set_mention_target"; target: MentionSpotlightTarget | null };
