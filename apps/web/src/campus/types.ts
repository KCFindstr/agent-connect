/**
 * Campus engine public types.
 *
 * Domain/runtime DTOs (`CampusSnapshot`, `TownObject`, `SeatRuntimeSnapshot`, …) come exclusively
 * from `@acr/shared-types`; this module only declares scene I/O contracts and the typed shape of the
 * art-pack JSON manifests (`manifest.json`, `rigs.json`, `furniture.json`).
 */
import type {
  AxialRotation,
  CampusSnapshot,
  CollaborationMode,
  GridCoord,
  ObjectId,
  PresetId,
  ProjectId,
  QuotaConfidence,
  SeatId,
  StationKind,
} from "@acr/shared-types";

import type { FourLedgersSnapshot } from "../services";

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

export interface RigPartSpec {
  file: string;
  /** Alternate texture used when facing left in Front-3/4 (Gemini heterochromia). */
  leftFile: string | null;
  width: number;
  height: number;
  parent: RigBone;
  scale: number;
  pivot: Vec2;
  offset: Vec2;
  farTint: boolean;
  /** Hide the part when the walk blend weight exceeds this value (Claude's book). */
  hideWhenWalkWeightGt: number | null;
}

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
  file: string;
  width: number;
  height: number;
  verticalStrips: readonly VerticalStrip[];
  pivot: { px: number; py: number };
  offset: { dx: number; dy: number };
  depthOffset: number;
}

export interface SeatAnchorSpec {
  dx: number;
  dz: number;
  isBack: boolean;
  facing: 1 | -1;
}

export interface SeatLayerSpec {
  anchorByRotation: Readonly<Record<RotationKey, SeatAnchorSpec>>;
  sitOffsetPx: { dx: number; dy: number };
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
  /** Mirror the art horizontally: SW / NE reuse the SE / NW art flipped. */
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
    seat: SeatLayerSpec | null;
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
// manifest.json
// ─────────────────────────────────────────────────────────────────────────────

export interface PackAssetEntry {
  id: string;
  file: string;
  width: number;
  height: number;
  bytes: number;
  sha256: string;
}

export interface PackManifest {
  schemaVersion: string;
  packId: string;
  name: string;
  license: string;
  style: string;
  manifests: { rigs: string | null; furniture: string };
  stats: {
    totalWebpCount: number;
    totalBytes: number;
    countsByCategory: Readonly<Record<string, number>>;
  };
  assets: Readonly<Record<string, readonly PackAssetEntry[]>>;
}

export type ManifestName = "manifest" | "rigs" | "furniture";

export interface AssetLoadReport {
  texturesLoaded: number;
  /** Pack-relative files that failed and were replaced by procedural art. */
  textureFallbacks: readonly string[];
  /** Manifests that failed to load/validate and were replaced by built-in defaults. */
  manifestFallbacks: readonly ManifestName[];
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

export interface BuildPlacementDraft {
  /** `furniture.json` item id (falls back to the station kind default). */
  assetId: string;
  stationKind: StationKind;
  rot: AxialRotation;
  /** Set when relocating an existing object instead of placing a new one. */
  movingObjectId: ObjectId | null;
}

export interface BuildModeState {
  enabled: boolean;
  draft: BuildPlacementDraft | null;
}

export type BuildBlockedReason = "occupied" | "out_of_bounds";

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

export interface MinimapMarker {
  id: string;
  kind: "seat" | "object";
  gx: number;
  gz: number;
  color: string;
  selected: boolean;
}

export interface MinimapState {
  gridBounds: GridBounds;
  /** Visible viewport corners projected onto the floor plane (TL, TR, BR, BL). */
  viewportCorners: readonly [GridPoint, GridPoint, GridPoint, GridPoint];
  zoom: number;
  markers: readonly MinimapMarker[];
}

// ─────────────────────────────────────────────────────────────────────────────
// Hit testing, drag & drop
// ─────────────────────────────────────────────────────────────────────────────

export type CampusHitResult =
  | { kind: "seat"; seatId: SeatId }
  | { kind: "subagent"; parentSeatId: SeatId; childId: string }
  | { kind: "object"; objectId: ObjectId }
  | { kind: "pod_table"; projectId: ProjectId }
  | { kind: "pod_rug"; projectId: ProjectId }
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
  | { kind: "floor"; gx: number; gz: number }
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
  context: NameplateContextStat | null;
  usage: NameplateUsageStat | null;
  subagentCount: number;
}

export interface NameplateOverlayItem extends SeatOverlayItemBase {
  kind: "nameplate";
  displayName: string;
  isLead: boolean;
  roleMonogram: string;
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
}

export interface ApprovalSealOverlayItem extends SeatOverlayItemBase {
  kind: "approval_seal";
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
  maxSpendUsdPerDay: number | null;
  /** `null` when workspace usage summary is unavailable. */
  turnsThisHour: number | null;
  maxTurnsPerHour: number | null;
}

export type ProjectedOverlayItem =
  | NameplateOverlayItem
  | BubbleOverlayItem
  | ApprovalSealOverlayItem
  | EdgeArrowOverlayItem
  | SubagentBadgeOverlayItem
  | ProjectTagOverlayItem;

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
  onSelectObject?: (objectId: ObjectId | null) => void;
  onSelectSubagent?: (parentSeatId: SeatId, childId: string) => void;
  onOpenApprovals?: (seatId: SeatId) => void;
  onInspectStation?: (objectId: ObjectId) => void;
  onOpenProjectTalk?: (projectId: ProjectId) => void;
  /** A Project Carpet (or its floating tag) was clicked outside Build Mode. */
  onOpenProjectShowcase?: (projectId: ProjectId) => void;
  onCharacterDrop?: (drop: CharacterDropResult) => void;
  onBuildPreviewChange?: (preview: BuildPlacementPreview | null) => void;
  onBuildPlace?: (preview: BuildPlacementPreview) => void;
  /** Build Mode: an existing object was clicked to be picked up / moved. */
  onBuildPickUp?: (objectId: ObjectId) => void;
  onBuildRotate?: () => void;
  onBuildCancel?: () => void;
  onHoverChange?: (hit: CampusHitResult | null) => void;
  onCameraChange?: (view: CameraViewState) => void;
  onAssetsReady?: (report: AssetLoadReport) => void;
  onRendererStatusChange?: (status: RendererStatus) => void;
}

export type CampusEngineCommand =
  | { kind: "focus_seat"; seatId: SeatId; rightInsetPx?: number }
  | { kind: "focus_world_point"; wx: number; wy: number; rightInsetPx?: number }
  | { kind: "zoom_by"; steps: number }
  | { kind: "rotate_camera"; steps: number }
  | { kind: "reset_camera" }
  | { kind: "save_bookmark"; id: string; label?: string | null }
  | { kind: "go_to_bookmark"; id: string }
  | { kind: "launch_paper_airplane"; fromSeatId: SeatId; toSeatId: SeatId }
  | { kind: "trigger_celebration"; seatId: SeatId }
  | { kind: "set_mention_target"; target: MentionSpotlightTarget | null };
