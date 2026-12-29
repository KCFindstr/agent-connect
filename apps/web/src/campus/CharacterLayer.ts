/**
 * Every on-campus character in the 2.5D Guildhouse: Lead/Worker seats and their clickable mini-chibi
 * subagents, as crisp camera-facing 2D cutout rigs (`RigAnimator`) standing strictly vertical at their
 * true floor point `(pos.gx, 0, pos.gz)`, so the hardware depth buffer sorts them against desks,
 * chairs and each other per pixel (no painter bias, none for subagents either).
 * Owns locomotion (4-directional Front/Back-3/4 walking resolved against the fixed iso camera),
 * station seating, drag pick-up + physical drop landing, contact shadows, tether dots, selection
 * rings, off-screen freezing and screen-space hit-testing. Floor FX live in the decal pass.
 *
 * Drag landing: a held character hangs above the floor with its contact shadow marking the exact
 * touch-down point. By default (`mode === "direct"`), releasing lands them directly at the drop
 * point (station seat or walkable floor) with zero walk animation; when the dev-only `walkOnDrop`
 * switch is enabled (`mode === "walk"`), they walk from their pre-drag spot to the drop target.
 */
import type { DerivedAnimationState, ObjectId, SeatId, SubagentSummary } from "@acr/shared-types";
import {
  CircleGeometry,
  type BufferGeometry,
  Group,
  Mesh,
  type MeshBasicMaterial,
  type Object3D,
  PlaneGeometry,
  type Raycaster,
  RingGeometry,
  Vector3,
} from "three";

import { seatVisualFamily } from "../ui";
import type { AssetPackLoader } from "./AssetPackLoader";
import type { ScreenPoint } from "./CameraController";
import { getDevicePref } from "../stores/devicePrefs";
import { LEAD_WALK_SPEED_TILES, MAX_VISIBLE_SUBAGENTS, SUBAGENT_WALK_SPEED_TILES } from "./constants";
import type { DragLanding } from "./dragLanding";
import { crewSlotPoint, type SeatPlacement, type WorkStyle } from "./furnitureGeometry";
import {
  IdleLifePlanner,
  findIdleGridPath,
  findNearestSafeWalkableCell,
  isSeatDropLoungeEligible,
  isSeatIdleEligible,
  stepIdleWaypointsFrame,
  tileOfPoint,
  type ErrandTarget,
  type IdleSeatInput,
  type IdleWorldContext,
} from "./idleLife";
import { cellKey, gridDeltaToScreen, type IsoProjection } from "./IsoMath";
import type { CampusPalette } from "./palette";
import { RigAnimator } from "./RigAnimator";
import { visitKindForAsset, type RigEmote, type RigVisitKind } from "./RigChoreography";
import type { ArcadePlayCue } from "./arcade/arcadeMatch";
import { resolveRigFamily, seatAnimationState, type SceneIndex, type SeatHome } from "./sceneModel";
import { clamp, expSmooth, shouldFreezeSprings } from "./SpringPhysics";
import {
  createNeutralLightSample,
  type CampusHitResult,
  type CharacterLightSample,
  type GridBounds,
  type GridPoint,
  type RigManifest,
  type Vec3,
} from "./types";
import {
  deterministicTieOffset,
  disposeObject3D,
  elevPxPerUnit,
  floorMaterial,
  FLOOR_ORDER,
  ISO_AZIMUTH,
  pxPerUnit,
  ROOM_HEIGHTS,
  viewRayShift,
} from "./world3d";

export interface CharacterLayerDeps {
  loader: AssetPackLoader;
  rigs: RigManifest;
  proj: IsoProjection;
  palette: CampusPalette;
  shadow: { color: number; alpha: number };
}

export interface CharacterFrameContext {
  idleWanderingEnabled?: boolean;
  dt: number;
  reduceMotion: boolean;
  project: (x: number, y: number, z: number) => ScreenPoint;
  viewport: { width: number; height: number };
  /** Sample theme x mood character lighting & nearest lantern rim light at a world feet point. */
  sampleLight?: (worldPos: Vec3, out: CharacterLightSample) => CharacterLightSample;
}

/** Drop-target preview ring under a held character. */
export interface DropMarker {
  point: GridPoint;
  tone: "seat" | "floor" | "invalid";
}

type EntityKind = "lead" | "subagent" | "dock_ghost";

interface Airborne {
  /** Height of the feet above the floor (scene units). */
  height: number;
  /** Downward speed (units/s). */
  velocity: number;
  startHeight: number;
  /** Floor point under the release position; the fall arcs from here onto `pos`. */
  from: GridPoint;
}

interface CharacterEntity {
  key: string;
  kind: EntityKind;
  seatId: SeatId;
  childId: string | null;
  family: string;
  rig: RigAnimator;
  shadow: Mesh<PlaneGeometry, MeshBasicMaterial>;
  pos: GridPoint;
  target: GridPoint;
  placement: SeatPlacement | null;
  mood: DerivedAnimationState;
  speed: number;
  sitBlend: number;
  offscreen: boolean;
  dragging: boolean;
  /** Feet position while held (world, includes the hang height). */
  dragPoint: Vec3;
  /** Post-drop fall (null when grounded). */
  air: Airborne | null;
  /** Seconds left to stand still after touching down. */
  settleT: number;
  slot: number;
  /** World feet (includes sit lift and fall height). */
  feet: Vec3;
  /** Floor direction to face while paused next to a lounge/decor item during idle strolls. */
  idleFaceDir: GridPoint | null;
  /** Asset id of the lounge/decor piece currently visited during an idle stroll (`null` otherwise). */
  idleVisitAssetId: string | null;
  /** Remaining BFS grid waypoints to follow cell-by-cell (empty for direct/non-routed targets). */
  waypoints: GridPoint[];
  /** Independent reaction delay before a subagent starts walking to a new target (seconds). */
  subagentDelayS: number;
  /** Deferred subagent destination waiting for `subagentDelayS` to elapse. */
  pendingSubagentTarget: GridPoint | null;
  /** Active spawn/despawn transition for subagent mini-chibis (`null` when steady). */
  transition: SubagentTransitionState | null;
  /** Per-character light sample buffer so rim direction history stays isolated per character (zero alloc). */
  lightSample: CharacterLightSample;
}

/** Where-and-how state a character keeps when its rig is rebuilt for a new appearance. */
type CarriedMotion = Pick<
  CharacterEntity,
  | "pos" | "target" | "placement" | "mood" | "speed" | "sitBlend" | "dragging" | "dragPoint" | "air" | "settleT" | "slot" | "feet"
  | "idleFaceDir" | "idleVisitAssetId" | "waypoints" | "subagentDelayS" | "pendingSubagentTarget" | "transition"
> & { facing: 1 | -1; back: boolean };

function carriedMotion(entity: CharacterEntity): CarriedMotion {
  return {
    pos: { ...entity.pos },
    target: { ...entity.target },
    placement: entity.placement,
    mood: entity.mood,
    speed: entity.speed,
    sitBlend: entity.sitBlend,
    dragging: entity.dragging,
    dragPoint: { ...entity.dragPoint },
    air: entity.air,
    settleT: entity.settleT,
    slot: entity.slot,
    feet: { ...entity.feet },
    idleFaceDir: entity.idleFaceDir,
    idleVisitAssetId: entity.idleVisitAssetId,
    waypoints: [...entity.waypoints],
    subagentDelayS: entity.subagentDelayS,
    pendingSubagentTarget: entity.pendingSubagentTarget,
    transition: entity.transition,
    facing: entity.rig.facingSign,
    back: entity.rig.isBackView,
  };
}

export interface SubagentTransitionState {
  phase: "entering" | "steady" | "exiting";
  elapsedS: number;
}

export interface SubagentTransitionPose {
  scale: number;
  alpha: number;
  liftUnits: number;
  done: boolean;
}

export const SUBAGENT_ENTER_DURATION_S = 0.36;
export const SUBAGENT_EXIT_DURATION_S = 0.32;
export const SUBAGENT_REDUCED_FADE_S = 0.16;

const STEADY_TRANSITION_POSE: SubagentTransitionPose = {
  scale: 1,
  alpha: 1,
  liftUnits: 0,
  done: false,
};

function easeOutBack(t: number): number {
  const c1 = 1.70158;
  const c3 = c1 + 1;
  const x = t - 1;
  return 1 + c3 * x * x * x + c1 * x * x;
}

/** Pure spawn/despawn curve for subagent mini-chibis (elastic pop/poof normally; gentle opacity fade when reduced motion is enabled). */
export function evaluateSubagentTransition(
  state: SubagentTransitionState | null,
  reduceMotion: boolean,
): SubagentTransitionPose {
  if (!state || state.phase === "steady") return STEADY_TRANSITION_POSE;
  const elapsed = Math.max(0, state.elapsedS);
  if (state.phase === "entering") {
    if (reduceMotion) {
      const u = clamp(elapsed / SUBAGENT_REDUCED_FADE_S, 0, 1);
      return { scale: 1, alpha: u, liftUnits: 0, done: u >= 1 };
    }
    const u = clamp(elapsed / SUBAGENT_ENTER_DURATION_S, 0, 1);
    const inv = 1 - u;
    return {
      scale: clamp(0.2 + 0.8 * easeOutBack(u), 0.2, 1.12),
      alpha: clamp(u / 0.45, 0, 1),
      liftUnits: inv * inv * 0.22,
      done: u >= 1,
    };
  }
  // Exiting
  if (reduceMotion) {
    const u = clamp(elapsed / SUBAGENT_REDUCED_FADE_S, 0, 1);
    return { scale: 1, alpha: 1 - u, liftUnits: 0, done: u >= 1 };
  }
  const u = clamp(elapsed / SUBAGENT_EXIT_DURATION_S, 0, 1);
  return {
    scale: Math.max(0.12, 1 - 0.88 * u * u),
    alpha: Math.max(0, 1 - Math.pow(u, 0.85)),
    liftUnits: u * 0.25,
    done: u >= 1,
  };
}

interface PendingHome {
  home: SeatHome;
  kind: "station" | "floor";
  /** `seatObjectId` at drop time; the override clears once the snapshot moves past it. */
  baselineObjectId: ObjectId | null;
  expiresAtS: number | null;
  mode: "direct" | "walk";
}

const ERRAND_WORK_STYLE_BY_ASSET: Readonly<Record<string, WorkStyle>> = {
  whiteboard: "writing",
  guild_whiteboard: "writing",
  drawing_corner: "sketching",
  research_nook: "reading",
  browser_bay: "typing",
  coding_desk: "typing",
};

function errandWorkStyleForAsset(assetId: string | null): WorkStyle | null {
  if (!assetId) return null;
  const style = ERRAND_WORK_STYLE_BY_ASSET[assetId];
  return style && style !== "none" ? style : null;
}

export interface CharacterAnchor {
  feet: Vec3;
  headTop: Vec3;
}

export interface SubagentAnchor extends CharacterAnchor {
  parentSeatId: SeatId;
  childId: string;
}

type FloorMesh = Mesh<BufferGeometry, MeshBasicMaterial>;

interface Puff {
  mesh: Mesh<RingGeometry, MeshBasicMaterial>;
  age: number;
}

const DOCK_GHOST_KEY = "dock-ghost";
const SUBAGENT_RETARGET_THRESHOLD = 0.65;
const SUBAGENT_LEASH_TILES = 1.75;
const SUBAGENT_REACTION_BASE_S = 0.14;
const SUBAGENT_REACTION_SLOT_S = 0.12;
const STATION_PENDING_TIMEOUT_S = 8;
/** Gravity for the post-drop fall (scene units/s²). */
const DROP_GRAVITY = 22;
/** Pause after touching down before walking on (s). */
const LANDING_SETTLE_S = 0.45;
/** Beyond this distance a re-homed character teleports instead of walking (tiles). */
const TELEPORT_TILES = 24;
/** Single-frame floor displacement above this is treated as a teleport jump and skipped for gait (tiles). */
const TELEPORT_JUMP_TILES = 2.5;
const PUFF_LIFE_S = 0.45;
/** The fixed iso camera's azimuth: walking directions resolve their 4-dir views against it. */
const CAMERA_YAW = ISO_AZIMUTH;

/** True when a live reusable subagent is parked in idle/sleeping standby between tasks. */
export function isSubagentIdle(child: SubagentSummary): boolean {
  return (
    child.lifecycleState === "idle" ||
    (child.lifecycleState === undefined && child.statusLabel.trim().toLowerCase() === "idle")
  );
}

export function subagentMood(child: SubagentSummary): DerivedAnimationState {
  if (child.pendingApprovalCount > 0) return "awaiting_approval";
  if (isSubagentIdle(child)) return "idle_sleeping";
  if (child.activeTool || child.lifecycleState === "running") return "running_turn";
  return "ready_hot";
}

/** How many subagents show per lead, and whether sleeping ones stay on stage. */
export interface SubagentDisplay {
  max: number;
  showIdle: boolean;
}

export const DEFAULT_SUBAGENT_DISPLAY: SubagentDisplay = { max: MAX_VISIBLE_SUBAGENTS, showIdle: false };

/** Sleeping idle subagents stay off-stage in the 3D Guildhouse to save rendering resources, unless asked to show. */
export function isSubagentVisibleOnCampus(child: SubagentSummary, showIdle = false): boolean {
  return showIdle || subagentMood(child) !== "idle_sleeping";
}

/** The subagents drawn beside one lead, in order, cut to the limit. */
export function visibleSubagents(children: readonly SubagentSummary[], display: SubagentDisplay): SubagentSummary[] {
  return children.filter((child) => isSubagentVisibleOnCampus(child, display.showIdle)).slice(0, display.max);
}

/** True only when a seat's home is a seated station chair (standing stations on adjacent floor tiles never exempt blocking decor). */
export function hasStationChairForHome(home: SeatHome): boolean {
  return home.placement !== null && home.placement.seatedPose;
}

/** Decide how entering Build Mode handles an actively strolling seat (`reduceMotion` snaps safely; normal motion delegates to BFS fallback). */
export function resolveBuildPauseTransition(reduceMotion: boolean): "snap_safe" | "preempt_bfs" {
  return reduceMotion ? "snap_safe" : "preempt_bfs";
}

export interface SubagentTargetInput {
  parentGoal: GridPoint;
  parentDragging: boolean;
  slot: number;
  currentPos: GridPoint;
  currentTarget: GridPoint;
  pendingTarget: GridPoint | null;
  delayS: number;
  dt: number;
  reduceMotion: boolean;
}

export interface SubagentTargetPlan {
  target: GridPoint;
  pendingTarget: GridPoint | null;
  delayS: number;
  changed: boolean;
}

/**
 * Independent locomotion planner for a subagent mini-chibi:
 * - Never orbits the lead while idle.
 * - Never micro-shifts `target` frame-by-frame in lockstep with the lead (which skipped walk animation).
 * - Holds ground while the lead is dragged, then walks independently after a short per-slot reaction delay
 *   once the lead's destination shifts beyond hysteresis or the leash is stretched.
 */
export function planSubagentTarget(input: SubagentTargetInput): SubagentTargetPlan {
  const {
    parentGoal,
    parentDragging,
    slot,
    currentPos,
    currentTarget,
    pendingTarget,
    delayS,
    dt,
    reduceMotion,
  } = input;
  const desired = crewSlotPoint(parentGoal, slot);

  if (reduceMotion) {
    const changed = Math.hypot(desired.gx - currentTarget.gx, desired.gz - currentTarget.gz) > 1e-4;
    return { target: desired, pendingTarget: null, delayS: 0, changed };
  }

  if (parentDragging) {
    return { target: currentTarget, pendingTarget: null, delayS: 0, changed: false };
  }

  const refTarget = pendingTarget ?? currentTarget;
  const shiftFromRef = Math.hypot(desired.gx - refTarget.gx, desired.gz - refTarget.gz);
  const leashDist = Math.hypot(desired.gx - currentPos.gx, desired.gz - currentPos.gz);
  const currentTargetError = Math.hypot(desired.gx - currentTarget.gx, desired.gz - currentTarget.gz);

  let nextPending = pendingTarget;
  let nextDelay = delayS;

  if (shiftFromRef >= SUBAGENT_RETARGET_THRESHOLD) {
    nextPending = desired;
    if (pendingTarget === null) {
      nextDelay = SUBAGENT_REACTION_BASE_S + (slot % MAX_VISIBLE_SUBAGENTS) * SUBAGENT_REACTION_SLOT_S;
    }
  } else if (nextPending === null && leashDist >= SUBAGENT_LEASH_TILES && currentTargetError > 0.12) {
    nextPending = desired;
    nextDelay = SUBAGENT_REACTION_BASE_S + (slot % MAX_VISIBLE_SUBAGENTS) * SUBAGENT_REACTION_SLOT_S;
  }

  if (nextPending !== null) {
    nextDelay = Math.max(0, nextDelay - Math.max(0, dt));
    if (nextDelay <= 0) {
      const changed = Math.hypot(nextPending.gx - currentTarget.gx, nextPending.gz - currentTarget.gz) > 1e-4;
      return { target: nextPending, pendingTarget: null, delayS: 0, changed };
    }
    return { target: currentTarget, pendingTarget: nextPending, delayS: nextDelay, changed: false };
  }

  return { target: currentTarget, pendingTarget: null, delayS: 0, changed: false };
}

/** Decide whether `CharacterLayer.sync()` should target `home.point`, hand off a parked fallback to BFS return, hold a safe fallback cell, or relocate to a safe cell. */
export function resolveSyncRestingTarget(
  homeSafe: boolean,
  currentPos: GridPoint,
  currentCellSafe: boolean,
  homePoint?: GridPoint,
):
  | { action: "home" }
  | { action: "preempt_bfs_return"; point: GridPoint }
  | { action: "hold_fallback"; point: GridPoint }
  | { action: "snap_safe_fallback" } {
  if (homeSafe) {
    if (homePoint && Math.hypot(currentPos.gx - homePoint.gx, currentPos.gz - homePoint.gz) > 0.14) {
      return { action: "preempt_bfs_return", point: { ...currentPos } };
    }
    return { action: "home" };
  }
  if (currentCellSafe) return { action: "hold_fallback", point: { ...currentPos } };
  return { action: "snap_safe_fallback" };
}

export class CharacterLayer {
  /** Character sprite planes (world pass). */
  readonly root = new Group();
  /** Contact shadows, rings, halos, tether dots, drop marker, landing puffs (decal pass). */
  readonly groundRoot = new Group();
  private readonly entities = new Map<string, CharacterEntity>();
  private readonly pending = new Map<SeatId, PendingHome>();
  private readonly homes = new Map<SeatId, SeatHome>();
  private readonly seatToObject = new Map<SeatId, ObjectId | null>();
  /** Iso px per scene unit along screen-right / of height. */
  private readonly ppu: number;
  private readonly elevPpu: number;
  private readonly plane = new PlaneGeometry(1, 1);
  private readonly selectionRings: Array<{ ring: FloorMesh; fill: FloorMesh }> = [];
  private readonly tetherDots: FloorMesh[] = [];
  private readonly dropMarker: FloorMesh;
  private readonly dropMarkerFill: FloorMesh;
  private dropMarkerState: DropMarker | null = null;
  private puffs: Puff[] = [];
  private selectedSeatId: SeatId | null = null;
  private selectedChildKey: string | null = null;
  private dragKey: string | null = null;
  private clock = 0;
  private hasSyncedOnce = false;
  private anyMoved = false;
  /** Sticky dirty flag set by direct teleports / rollbacks between frames so `movedLastFrame` never drops them. */
  private pendingMoved = false;
  private readonly scratch = new Vector3();
  private readonly idlePlanner = new IdleLifePlanner();
  private sceneIndex: SceneIndex | null = null;
  private idleWorld: IdleWorldContext = { walkable: new Set(), blocked: new Set(), spots: [] };
  private idlePausedForBuild = false;
  private matricesDirty = true;
  /** Seats on a daemon outing (no idle stroll of their own), their visit pose and arcade body language. */
  private outingSeats: ReadonlySet<SeatId> = new Set();
  private readonly visitOverrides = new Map<SeatId, RigVisitKind>();
  private readonly playCues = new Map<SeatId, ArcadePlayCue>();

  constructor(private readonly deps: CharacterLayerDeps) {
    this.root.name = "campus:characters";
    this.groundRoot.name = "campus:character-floor";
    this.ppu = pxPerUnit(deps.proj);
    this.elevPpu = elevPxPerUnit(deps.proj);
    const { palette } = deps;
    for (let i = 0; i < 2; i += 1) {
      const fill = this.floorMesh(new CircleGeometry(0.3, 40), palette.goldHi, FLOOR_ORDER.ring);
      const ring = this.floorMesh(new RingGeometry(0.34, 0.4, 40), palette.goldHi, FLOOR_ORDER.ring + 0.25);
      this.selectionRings.push({ ring, fill });
    }
    this.dropMarkerFill = this.floorMesh(new CircleGeometry(0.28, 40), palette.mint, FLOOR_ORDER.marker);
    this.dropMarker = this.floorMesh(new RingGeometry(0.3, 0.38, 40), palette.mint, FLOOR_ORDER.marker + 0.5);
  }

  /** Update the walkable/blocked/decor world view used by cozy idle life strolls. */
  setIdleWorld(world: IdleWorldContext): void {
    this.idleWorld = world;
  }

  /** Live manual floor-drop positions (used by Build Mode presets/imports so decor never covers parked companions). */
  getManualFloorPoints(): GridPoint[] {
    const points: GridPoint[] = [];
    for (const pending of this.pending.values()) {
      if (pending.kind === "floor") {
        points.push({ gx: pending.home.point.gx, gz: pending.home.point.gz });
      }
    }
    return points;
  }

  /** Suspend idle strolling while Build Mode is open: snap strictly to a verified safe cell under `reduceMotion`, or delegate to live BFS preemption otherwise. */
  setIdlePausedForBuild(paused: boolean, reduceMotion = false): void {
    const entering = paused && !this.idlePausedForBuild;
    this.idlePausedForBuild = paused;
    if (!entering) return;
    const transition = resolveBuildPauseTransition(reduceMotion);
    for (const [seatId, home] of this.homes) {
      const entity = this.entities.get(seatId);
      if (!entity || entity.dragging) continue;
      if (this.pending.get(seatId)?.kind === "floor") continue;
      const wasActive =
        this.idlePlanner.isActive(seatId) ||
        this.idlePlanner.isReturningHome(seatId) ||
        entity.waypoints.length > 0;
      if (!wasActive) continue;
      if (transition === "snap_safe") {
        this.idlePlanner.cancelSeat(seatId);
        this.snapEntityToSafeHomeOrFallback(seatId, entity, home);
      } else {
        // Keep Build Mode returns under live IdleLifePlanner validation (safe home snap OR obstacle-avoiding BFS fallback).
        this.idlePlanner.preemptSeatToReturn(seatId);
      }
    }
  }

  /** Reconcile seats + subagents with the current snapshot. */
  sync(index: SceneIndex, homes: ReadonlyMap<SeatId, SeatHome>, walkOnDrop = false): void {
    this.sceneIndex = index;
    const alive = new Set<string>();
    this.homes.clear();
    for (const [seatId, home] of homes) this.homes.set(seatId, home);
    for (const seat of index.seats) {
      const seatObjectId = seat.seatObjectId ?? null;
      const prevObjectId = this.seatToObject.get(seat.seatId);
      const pending = this.pending.get(seat.seatId);
      const stationChanged = prevObjectId !== undefined && prevObjectId !== seatObjectId;
      if (pending && pending.baselineObjectId !== seatObjectId) this.pending.delete(seat.seatId);
      this.seatToObject.set(seat.seatId, seatObjectId);
      const home = this.pending.get(seat.seatId)?.home ?? homes.get(seat.seatId);
      if (!home) continue;
      const family = resolveRigFamily(seatVisualFamily(seat), this.deps.rigs);
      const existed = this.entities.has(seat.seatId);
      const lead = this.ensureEntity(seat.seatId, "lead", seat.seatId, null, family, home.point);
      const mood = seatAnimationState(index, seat.seatId);
      lead.mood = mood;
      if (stationChanged) {
        this.idlePlanner.cancelSeat(seat.seatId);
        lead.waypoints = [];
      }
      const runtime = index.runtimesBySeat.get(seat.seatId);
      const hasManualFloorOverride = this.pending.get(seat.seatId)?.kind === "floor";
      const idleInput: IdleSeatInput = {
        seatId: seat.seatId,
        autonomyMode: seat.autonomyMode,
        lifecycleState: seat.lifecycleState,
        userPaused: seat.userAsleep === true || seat.userPaused === true,
        derivedAnimation: mood,
        hasActiveTurn:
          runtime?.activeOperation != null &&
          (runtime.activeOperation.state === "dispatching" ||
            runtime.activeOperation.state === "accepted" ||
            runtime.activeOperation.state === "cancelling"),
        hasPendingApproval: (runtime?.pendingApprovals.length ?? 0) > 0,
        hasManualFloorOverride,
        isDragging: lead.dragging,
        onOuting: this.outingSeats.has(seat.seatId),
        pos: lead.pos,
        homePoint: home.point,
      };
      // A floor-parked seat out on a drop visit uses the drop gate (see `isSeatDropLoungeEligible`).
      const idleEligible = hasManualFloorOverride
        ? isSeatDropLoungeEligible(idleInput, this.idlePausedForBuild)
        : isSeatIdleEligible(idleInput, this.idlePausedForBuild, this.idlePlanner.isOnErrand(seat.seatId));
      if (!idleEligible && this.idlePlanner.isActive(seat.seatId)) {
        lead.speed = LEAD_WALK_SPEED_TILES;
        lead.idleFaceDir = null;
        lead.idleVisitAssetId = null;
        if (lead.dragging) {
          this.idlePlanner.cancelSeat(seat.seatId);
          lead.waypoints = [];
        } else {
          // Keep Build Mode & work/approval-preempted returns under LIVE per-tick validation inside IdleLifePlanner
          // (a floor-parked seat walks back to her drop point). Drop the outbound walk now: if she has not left
          // home yet the planner settles her with no new route, and stale waypoints would carry her on.
          this.idlePlanner.preemptSeatToReturn(seat.seatId);
          lead.waypoints = [];
          lead.target = { ...lead.pos };
        }
      } else if (
        !this.idlePlanner.isActive(seat.seatId) &&
        !this.idlePlanner.isReturningHome(seat.seatId) &&
        !this.idlePlanner.isWalkingToErrand(seat.seatId) &&
        lead.waypoints.length === 0
      ) {
        const homeSafe = this.isHomeSafeToSnap(seat.seatId, home);
        const curKey = cellKey(Math.floor(lead.pos.gx), Math.floor(lead.pos.gz));
        const otherOccupied = this.otherLeadOccupiedTiles(seat.seatId);
        const curSafe =
          (this.idleWorld.walkable.size === 0 || this.idleWorld.walkable.has(curKey)) &&
          !this.idleWorld.blocked.has(curKey) &&
          !otherOccupied.has(curKey);
        const decision = resolveSyncRestingTarget(
          homeSafe,
          lead.pos,
          curSafe,
          // Floor-parked seats too: away from the drop point, the planner walks her back around furniture.
          this.idleWorld.walkable.size > 0 ? home.point : undefined,
        );
        if (decision.action === "home") {
          lead.target = home.point;
          lead.placement = home.placement;
          lead.speed = LEAD_WALK_SPEED_TILES;
          lead.idleFaceDir = null;
          lead.idleVisitAssetId = null;
        } else if (decision.action === "preempt_bfs_return") {
          this.idlePlanner.markSeatNeedsReturn(seat.seatId);
          lead.target = decision.point;
          lead.placement = null;
          lead.speed = LEAD_WALK_SPEED_TILES;
          lead.idleFaceDir = null;
          lead.idleVisitAssetId = null;
        } else if (decision.action === "hold_fallback") {
          lead.target = decision.point;
          lead.placement = null;
          lead.speed = LEAD_WALK_SPEED_TILES;
          lead.idleFaceDir = null;
          lead.idleVisitAssetId = null;
        } else {
          this.snapEntityToSafeHomeOrFallback(seat.seatId, lead, home);
        }
      }
      // Production (`walkOnDrop === false`): confirmed relocations / cross-pod Summary Fork moves
      // place the seat directly at its confirmed station (or verified safe fallback) instead of walking across the room.
      if (existed && stationChanged && !walkOnDrop && !lead.dragging) {
        this.snapEntityToSafeHomeOrFallback(seat.seatId, lead, home);
      }
      alive.add(lead.key);

      const children = visibleSubagents(index.runtimesBySeat.get(seat.seatId)?.subagents ?? [], {
        max: getDevicePref("campus.maxSubagents"),
        showIdle: getDevicePref("campus.showIdleSubagents"),
      });
      // Mini-chibis gather on the camera side of the station (in front of NW / NE desks too).
      const crewOrigin = home.placement?.crewOrigin ?? home.point;
      children.forEach((child, slot) => {
        const key = `${seat.seatId}/${child.childId}`;
        const existedMini = this.entities.has(key);
        const mini = this.ensureEntity(key, "subagent", seat.seatId, child.childId, family, crewSlotPoint(crewOrigin, slot));
        mini.slot = slot;
        mini.mood = subagentMood(child);
        if (!existedMini && this.hasSyncedOnce) {
          mini.transition = { phase: "entering", elapsedS: 0 };
          this.spawnPuff(mini.pos, 0.65);
        } else if (mini.transition?.phase === "exiting") {
          mini.transition = { phase: "entering", elapsedS: 0 };
          this.spawnPuff(mini.pos, 0.55);
        }
        alive.add(key);
      });
    }
    for (const [key, entity] of [...this.entities.entries()]) {
      if (alive.has(key) || key === DOCK_GHOST_KEY) continue;
      if (entity.kind === "subagent") {
        if (entity.transition?.phase !== "exiting") {
          entity.transition = { phase: "exiting", elapsedS: 0 };
          entity.waypoints = [];
          entity.pendingSubagentTarget = null;
          this.spawnPuff(entity.pos, 0.65);
        }
        continue;
      }
      this.removeEntity(key);
    }
    for (const seatId of [...this.pending.keys()]) {
      if (!index.seatsById.has(seatId)) this.pending.delete(seatId);
    }
    this.hasSyncedOnce = true;
  }

  /** Update contact shadow color/opacity/visibility when hot-swapping themes or moods. */
  refreshShadow(shadow: { color: number; alpha: number; enabled: boolean }): void {
    this.deps.shadow = shadow;
    for (const entity of this.entities.values()) {
      entity.shadow.material.color.setHex(shadow.color);
      entity.shadow.material.opacity = shadow.alpha * 1.6;
      entity.shadow.visible = shadow.enabled;
    }
  }

  setSelection(seatId: SeatId | null, subagent: { parentSeatId: SeatId; childId: string } | null): void {
    this.selectedSeatId = seatId;
    this.selectedChildKey = subagent ? `${subagent.parentSeatId}/${subagent.childId}` : null;
  }

  /** Locally keep a dropped character at `home` until the snapshot acknowledges the move. */
  setPendingHome(seatId: SeatId, home: SeatHome, kind: "station" | "floor", mode: "direct" | "walk" = "direct"): void {
    // Replaces any earlier drop's lounge visit; a floor drop beside a lounge prop cues a fresh one.
    this.idlePlanner.cancelSeat(seatId);
    if (kind === "floor") this.idlePlanner.requestDropVisit(seatId);
    this.pending.set(seatId, {
      home,
      kind,
      baselineObjectId: this.seatToObject.get(seatId) ?? null,
      expiresAtS: kind === "station" ? this.clock + STATION_PENDING_TIMEOUT_S : null,
      mode,
    });
    const entity = this.entities.get(seatId);
    if (entity) {
      entity.target = home.point;
      entity.placement = home.placement;
      entity.speed = LEAD_WALK_SPEED_TILES;
      entity.idleFaceDir = null;
      entity.idleVisitAssetId = null;
      entity.waypoints = [];
    }
  }

  /** Drop any local home override so the seat uses its snapshot home again. */
  clearPendingHome(seatId: SeatId): void {
    this.idlePlanner.cancelSeat(seatId);
    this.pending.delete(seatId);
    const entity = this.entities.get(seatId);
    const home = this.homes.get(seatId);
    if (entity && home) {
      entity.target = home.point;
      entity.placement = home.placement;
      entity.speed = LEAD_WALK_SPEED_TILES;
      entity.idleFaceDir = null;
      entity.idleVisitAssetId = null;
      entity.waypoints = [];
    }
  }

  /** Restore a seat to its snapshot home (directly when `walk` is false, or walking when true). */
  restoreSeatHome(seatId: SeatId, walk = false): void {
    this.idlePlanner.cancelSeat(seatId);
    this.pending.delete(seatId);
    const entity = this.entities.get(seatId);
    const home = this.homes.get(seatId);
    if (!entity || !home) return;
    entity.target = { ...home.point };
    entity.placement = home.placement;
    entity.speed = LEAD_WALK_SPEED_TILES;
    entity.idleFaceDir = null;
    entity.idleVisitAssetId = null;
    entity.waypoints = [];
    entity.air = null;
    entity.settleT = 0;
    entity.rig.resetTransientMotion();
    if (!walk) {
      entity.pos = { ...home.point };
      entity.sitBlend = home.placement ? 1 : 0;
      entity.feet = { x: home.point.gx, y: 0, z: home.point.gz };
    }
    this.anyMoved = true;
    this.pendingMoved = true;
  }

  /** Directly place a seat at `home` without a walk animation (used for dock/HTML5 direct drops). */
  placeSeatDirect(seatId: SeatId, home: SeatHome, kind: "station" | "floor"): void {
    this.setPendingHome(seatId, home, kind, "direct");
    const entity = this.entities.get(seatId);
    if (!entity) return;
    entity.pos = { ...home.point };
    entity.air = null;
    entity.settleT = 0;
    entity.sitBlend = kind === "station" ? 1 : 0;
    entity.feet = { x: home.point.gx, y: 0, z: home.point.gz };
    entity.rig.resetTransientMotion();
    this.anyMoved = true;
    this.pendingMoved = true;
    this.matricesDirty = true;
  }

  /** Live rig handle for a lead seat (tests / diagnostics). */
  getLeadRig(seatId: SeatId): RigAnimator | null {
    const entity = this.entities.get(seatId);
    return entity && entity.kind === "lead" ? entity.rig : null;
  }

  /** Clip off-screen characters & floor decals to `visibleBounds` (dragged characters always stay visible). */
  cullToBounds(visibleBounds: GridBounds): { visible: number; total: number } {
    let visible = 0;
    for (const entity of this.entities.values()) {
      const onScreen =
        entity.dragging ||
        (entity.pos.gx >= visibleBounds.minGx &&
          entity.pos.gx <= visibleBounds.maxGx &&
          entity.pos.gz >= visibleBounds.minGz &&
          entity.pos.gz <= visibleBounds.maxGz);
      entity.rig.root.visible = onScreen;
      entity.shadow.visible = onScreen;
      entity.rig.floorFx.visible = onScreen;
      if (onScreen) visible += 1;
    }
    return { visible, total: this.entities.size };
  }

  triggerCelebration(seatId: SeatId): void {
    this.entities.get(seatId)?.rig.triggerCelebration();
  }

  triggerHop(seatId: SeatId): void {
    this.entities.get(seatId)?.rig.triggerHop();
  }

  playEmote(seatId: SeatId, emote: RigEmote): void {
    this.entities.get(seatId)?.rig.playEmote(emote);
  }

  talkFor(seatId: SeatId, seconds: number): void {
    this.entities.get(seatId)?.rig.talkFor(seconds);
  }

  /** Seats the daemon sent on an outing: their idle strolls hold until it ends. */
  setOutingSeats(seats: ReadonlySet<SeatId>): void {
    this.outingSeats = seats;
  }

  /** What a seat does on arrival at an outing (a spectator watches the arcade instead of playing). */
  setVisitOverride(seatId: SeatId, visit: RigVisitKind | null): void {
    if (visit) this.visitOverrides.set(seatId, visit);
    else this.visitOverrides.delete(seatId);
  }

  /** Arcade body language for the player (copied each frame; `null` clears). */
  setPlayCue(seatId: SeatId, cue: Readonly<ArcadePlayCue> | null): void {
    if (!cue) {
      this.playCues.delete(seatId);
      this.entities.get(seatId)?.rig.setPlayCue(null);
      return;
    }
    const current = this.playCues.get(seatId);
    if (current) Object.assign(current, cue);
    else this.playCues.set(seatId, { ...cue });
  }

  /** Turn a seat's head toward another seat for a moment (a nearby agent's treat). */
  glanceAt(seatId: SeatId, targetSeatId: SeatId): void {
    const entity = this.entities.get(seatId);
    const target = this.entities.get(targetSeatId);
    if (!entity || !target) return;
    const dx = gridDeltaToScreen(target.pos.gx - entity.pos.gx, target.pos.gz - entity.pos.gz, this.deps.proj).x;
    if (Math.abs(dx) < 1e-3) return;
    const side = (dx > 0 ? 1 : -1) * entity.rig.facingSign;
    entity.rig.glanceToward(side > 0 ? 1 : -1);
  }

  /** True while the seat is back at its home and not walking anywhere. */
  isSettledAtHome(seatId: SeatId): boolean {
    const entity = this.entities.get(seatId);
    const home = this.homes.get(seatId);
    if (!entity || !home || entity.dragging || entity.waypoints.length > 0) return false;
    if (this.idlePlanner.isActive(seatId) || this.idlePlanner.isReturningHome(seatId) || this.idlePlanner.isWalkingToErrand(seatId)) return false;
    return Math.hypot(entity.pos.gx - home.point.gx, entity.pos.gz - home.point.gz) <= 0.2;
  }

  /** Lead seats within `radius` tiles of `seatId` (treat reactions). */
  seatsNear(seatId: SeatId, radius: number): SeatId[] {
    const origin = this.entities.get(seatId);
    if (!origin) return [];
    const near: SeatId[] = [];
    for (const entity of this.entities.values()) {
      if (entity.kind !== "lead" || entity.seatId === seatId) continue;
      if (Math.hypot(entity.pos.gx - origin.pos.gx, entity.pos.gz - origin.pos.gz) <= radius) near.push(entity.seatId);
    }
    return near;
  }

  /** Every lead seat currently on screen (the room cheers). */
  visibleLeadSeats(): SeatId[] {
    const seats: SeatId[] = [];
    for (const entity of this.entities.values()) if (entity.kind === "lead" && !entity.offscreen) seats.push(entity.seatId);
    return seats;
  }

  /** Walk beside one of `objectIds`, beside another seat, or home, then come back. */
  requestErrand(seatId: SeatId, target: ErrandTarget): void {
    if (this.entities.has(seatId)) this.idlePlanner.requestErrand(seatId, target);
  }

  /** Seats that reached an errand destination on the last tick. */
  takeArrivedErrands(): SeatId[] {
    const arrived = this.idlePlanner.takeArrivedErrands();
    for (const seatId of arrived) {
      const entity = this.entities.get(seatId);
      if (entity?.idleVisitAssetId === "peer_visit") {
        entity.rig.playEmote("wave");
        entity.rig.talkFor(2.4);
      }
    }
    return arrived;
  }

  /** True while a character stands beside the teammate it walked over to. */
  isVisitingPeer(seatId: SeatId): boolean {
    return this.entities.get(seatId)?.idleVisitAssetId === "peer_visit";
  }

  /** True while any character has active waypoints, a queued/active errand trip, or spawn/despawn transitions. */
  hasActiveMotion(): boolean {
    if (this.pendingMoved || this.anyMoved || this.puffs.length > 0) return true;
    for (const entity of this.entities.values()) {
      if (entity.waypoints.length > 0 || entity.air !== null) return true;
      if (entity.transition !== null && entity.transition.phase !== "steady") return true;
      if (
        entity.kind === "lead" &&
        (this.idlePlanner.isWalkingToErrand(entity.seatId) || this.idlePlanner.isOnErrand(entity.seatId))
      ) {
        return true;
      }
    }
    return false;
  }

  // ── drag ──────────────────────────────────────────────────────────────────

  beginSeatDrag(seatId: SeatId, point: Vec3): boolean {
    const entity = this.entities.get(seatId);
    if (!entity) return false;
    this.idlePlanner.cancelSeat(seatId);
    entity.speed = LEAD_WALK_SPEED_TILES;
    entity.idleFaceDir = null;
    entity.idleVisitAssetId = null;
    entity.waypoints = [];
    this.startDrag(entity, point);
    return true;
  }

  beginDockDrag(modelFamily: string, point: Vec3): void {
    this.removeEntity(DOCK_GHOST_KEY);
    const family = resolveRigFamily(modelFamily, this.deps.rigs);
    const ghost = this.ensureEntity(DOCK_GHOST_KEY, "dock_ghost", "", null, family, { gx: point.x, gz: point.z });
    this.startDrag(ghost, point);
  }

  /** Move the held character's feet to `point` (world; `y` = hang height above the floor). */
  moveDrag(point: Vec3, pointerVx: number): void {
    const entity = this.dragKey ? this.entities.get(this.dragKey) : undefined;
    if (!entity) return;
    entity.dragPoint = { ...point };
    entity.rig.nudgeDrag(pointerVx);
    this.matricesDirty = true;
  }

  /** Grab-point height above the feet of the held character (scene units), for pointer alignment. */
  get dragHangHeight(): number {
    const entity = this.dragKey ? this.entities.get(this.dragKey) : undefined;
    return entity ? entity.rig.dragHangPx / this.elevPpu : 0;
  }

  /** Feet of the held character (world), or `null` when nothing is held. */
  get dragPoint(): Vec3 | null {
    const entity = this.dragKey ? this.entities.get(this.dragKey) : undefined;
    return entity ? entity.dragPoint : null;
  }

  /**
   * Release the held character. Under `"direct"` (default), a seat lands immediately at
   * `landing.point` with zero walk animation; under `"walk"` (dev-only toggle), it keeps its
   * pre-drag `pos` and walks across the 3D floor to the destination. A dock ghost dissolves.
   */
  endDrag(landing: DragLanding | null, reduceMotion = false): SeatId | null {
    const entity = this.dragKey ? this.entities.get(this.dragKey) : undefined;
    this.dragKey = null;
    this.setDropMarker(null);
    if (!entity) return null;
    if (entity.kind === "dock_ghost") {
      this.spawnPuff({ gx: entity.dragPoint.x, gz: entity.dragPoint.z }, 0.8);
      this.removeEntity(entity.key);
      return null;
    }
    entity.dragging = false;
    const release = { gx: entity.dragPoint.x, gz: entity.dragPoint.z };
    const mode = landing?.mode ?? "direct";
    if (mode === "walk") {
      entity.air = null;
      entity.settleT = 0;
      entity.sitBlend = 0;
      entity.rig.resetTransientMotion();
      entity.feet = { x: entity.pos.gx, y: 0, z: entity.pos.gz };
      if (landing?.home) this.setPendingHome(entity.seatId, landing.home.home, landing.home.kind, "walk");
      else this.clearPendingHome(entity.seatId);
      this.anyMoved = true;
      this.pendingMoved = true;
      this.matricesDirty = true;
      return entity.seatId;
    }
    // No new home (invalid or cancelled drop): back to where they stood when picked up, and they stay
    // there rather than finish a walk the pickup interrupted.
    const point = landing?.point ?? entity.pos;
    const height = Math.max(0, entity.dragPoint.y);
    const isStation = landing?.home?.kind === "station";
    entity.pos = { ...point };
    if (landing?.home) entity.sitBlend = isStation ? 1 : 0;
    entity.air = reduceMotion || height < 1e-3 ? null : { height, velocity: 0, startHeight: height, from: release };
    entity.settleT = reduceMotion || isStation ? 0 : LANDING_SETTLE_S;
    if (!entity.air) entity.rig.resetTransientMotion();
    entity.feet = { x: entity.air ? release.gx : point.gx, y: entity.air?.height ?? 0, z: entity.air ? release.gz : point.gz };
    if (!entity.air && !reduceMotion) entity.rig.triggerLand(0.4);
    if (landing?.home) this.setPendingHome(entity.seatId, landing.home.home, landing.home.kind, "direct");
    else {
      entity.target = { ...point };
      // A cancelled re-drag of a floor-parked seat: the planner routes her back to her drop point.
      if (this.pending.get(entity.seatId)?.kind === "floor") this.idlePlanner.markSeatNeedsReturn(entity.seatId);
    }
    this.anyMoved = true;
    this.pendingMoved = true;
    this.matricesDirty = true;
    return entity.seatId;
  }

  get isDragging(): boolean {
    return this.dragKey !== null;
  }

  /** Where the held lead character stood when picked up (its position does not move while held). */
  get dragOrigin(): GridPoint | null {
    const entity = this.dragKey ? this.entities.get(this.dragKey) : undefined;
    return entity && entity.kind === "lead" ? { ...entity.pos } : null;
  }

  get draggedSeatId(): SeatId | null {
    const entity = this.dragKey ? this.entities.get(this.dragKey) : undefined;
    return entity && entity.kind === "lead" ? entity.seatId : null;
  }

  setDropMarker(marker: DropMarker | null): void {
    this.dropMarkerState = marker;
  }

  // ── queries ───────────────────────────────────────────────────────────────

  getSeatAnchor(seatId: SeatId): CharacterAnchor | null {
    const entity = this.entities.get(seatId);
    return entity ? this.anchorOf(entity) : null;
  }

  getSeatGridPoint(seatId: SeatId): GridPoint | null {
    return this.entities.get(seatId)?.pos ?? null;
  }

  /** Per-frame lookup of one subagent's anchor (`null` when it is not on stage or is fading out). */
  getSubagentAnchor(seatId: SeatId, childId: string): CharacterAnchor | null {
    const entity = this.entities.get(`${seatId}/${childId}`);
    return entity && entity.kind === "subagent" && entity.transition?.phase !== "exiting" ? this.anchorOf(entity) : null;
  }

  subagentAnchors(): SubagentAnchor[] {
    const out: SubagentAnchor[] = [];
    for (const entity of this.entities.values()) {
      if (entity.kind !== "subagent" || entity.childId === null || entity.transition?.phase === "exiting") continue;
      out.push({ ...this.anchorOf(entity), parentSeatId: entity.seatId, childId: entity.childId });
    }
    return out;
  }

  /**
   * Pixel-accurate orthographic ray hit test against every posed character part (leads & subagents),
   * sorted strictly front-to-back by true 3D ray distance with sprite alpha coverage verification.
   */
  hitTestRayWithDepth(
    raycaster: Raycaster,
    excludeKey?: string,
    minAlpha = 0.1,
  ): { hit: CampusHitResult; distance: number; entityKey: string } | null {
    if (this.matricesDirty) {
      this.root.updateMatrixWorld(true);
      this.matricesDirty = false;
    }
    const meshes: Object3D[] = [];
    const owners = new Map<Object3D, { entity: CharacterEntity; file: string }>();
    for (const entity of this.entities.values()) {
      if (entity.dragging || entity.kind === "dock_ghost" || entity.transition?.phase === "exiting" || entity.key === excludeKey || !entity.rig.root.visible) continue;
      for (const part of entity.rig.pickableParts()) {
        meshes.push(part.mesh);
        owners.set(part.mesh, { entity, file: part.file });
      }
    }
    if (meshes.length === 0) return null;
    const hits = raycaster.intersectObjects(meshes, false);
    for (const hit of hits) {
      if (!hit.object.visible) continue;
      const owner = owners.get(hit.object);
      if (!owner) continue;
      if (hit.uv && this.deps.loader.alphaAt(owner.file, hit.uv.x, hit.uv.y) < minAlpha) continue;
      const { entity } = owner;
      const result: CampusHitResult =
        entity.kind === "subagent" && entity.childId
          ? { kind: "subagent", parentSeatId: entity.seatId, childId: entity.childId }
          : { kind: "seat", seatId: entity.seatId };
      return { hit: result, distance: hit.distance, entityKey: entity.key };
    }
    return null;
  }

  /** True when the canvas-local rect overlaps any visible character's projected silhouette. */
  intersectsScreenRect(x0: number, y0: number, x1: number, y1: number, project: CharacterFrameContext["project"]): boolean {
    for (const entity of this.entities.values()) {
      if (entity.dragging || entity.kind === "dock_ghost") continue;
      const rect = this.screenRect(entity, project, 0);
      if (rect && x1 >= rect.x0 && x0 <= rect.x1 && y1 >= rect.y0 && y0 <= rect.y1) return true;
    }
    return false;
  }

  // ── frame ─────────────────────────────────────────────────────────────────

  /** True when any character changed grid position during the last `update` (minimap dirtiness). */
  get movedLastFrame(): boolean {
    return this.anyMoved;
  }

  update(ctx: CharacterFrameContext): void {
    const { dt } = ctx;
    this.anyMoved = this.pendingMoved;
    this.pendingMoved = false;
    this.clock += dt;
    for (const [seatId, pending] of this.pending) {
      if (pending.expiresAtS !== null && this.clock > pending.expiresAtS) {
        this.restoreSeatHome(seatId, pending.mode === "walk");
      }
    }
    this.tickIdleLife(dt, ctx.reduceMotion, ctx.idleWanderingEnabled ?? true);
    const finishedExits: string[] = [];
    for (const entity of this.entities.values()) {
      const exiting = entity.transition?.phase === "exiting";
      if (entity.kind === "subagent" && !exiting) this.updateMiniTarget(entity, dt, ctx.reduceMotion);
      let transitionPose = STEADY_TRANSITION_POSE;
      if (entity.transition !== null) {
        entity.transition.elapsedS += dt;
        transitionPose = evaluateSubagentTransition(entity.transition, ctx.reduceMotion);
        if (transitionPose.done) {
          if (entity.transition.phase === "exiting") {
            finishedExits.push(entity.key);
            continue;
          }
          entity.transition = null;
          transitionPose = STEADY_TRANSITION_POSE;
        }
      }
      this.updateEntity(entity, ctx, transitionPose);
    }
    for (const key of finishedExits) {
      this.removeEntity(key);
    }
    this.matricesDirty = true;
    this.drawFloorFx(ctx);
  }

  destroy(): void {
    this.idlePlanner.clear();
    for (const key of [...this.entities.keys()]) this.removeEntity(key);
    for (const puff of this.puffs) disposeObject3D(puff.mesh);
    this.puffs = [];
    this.plane.dispose();
    disposeObject3D(this.root);
    disposeObject3D(this.groundRoot);
  }

  // ── internals ─────────────────────────────────────────────────────────────

  private floorMesh(geometry: BufferGeometry, color: number, renderOrder: number): FloorMesh {
    const mesh: FloorMesh = new Mesh(geometry, floorMaterial({ color, opacity: 0 }));
    mesh.rotation.x = -Math.PI / 2;
    mesh.renderOrder = renderOrder;
    mesh.visible = false;
    mesh.raycast = () => undefined;
    this.groundRoot.add(mesh);
    return mesh;
  }

  private ensureEntity(
    key: string,
    kind: EntityKind,
    seatId: SeatId,
    childId: string | null,
    family: string,
    spawn: GridPoint,
  ): CharacterEntity {
    const existing = this.entities.get(key);
    if (existing && existing.family === family) return existing;
    // An appearance swap (Profile tab) rebuilds the rig but keeps the character where it stands.
    const carried = existing ? carriedMotion(existing) : null;
    const carriedDrag = existing !== undefined && this.dragKey === key;
    if (existing) this.removeEntity(key);
    const { rigs, loader, palette, shadow } = this.deps;
    const spec = rigs.characters[family] ?? Object.values(rigs.characters)[0];
    if (!spec) throw new Error("rigs manifest has no characters");
    const scale = kind === "subagent" ? rigs.kinematics.scales.subagent : rigs.kinematics.scales.lead;
    const rig = new RigAnimator(spec, rigs.kinematics, loader, scale, palette, this.ppu, {
      seed: key,
      compactArms: kind === "subagent",
    });
    // Strictly vertical plane facing the fixed camera; the `1 / cos 30°` stretch keeps rig px 1:1.
    rig.root.rotation.y = CAMERA_YAW;
    rig.lean.scale.y = this.ppu / this.elevPpu;
    const blob = new Mesh(this.plane, floorMaterial({ color: shadow.color, map: loader.utilityTexture("blobShadow"), opacity: shadow.alpha * 1.6 }));
    blob.rotation.x = -Math.PI / 2;
    blob.renderOrder = FLOOR_ORDER.characterShadow;
    blob.raycast = () => undefined;
    this.groundRoot.add(blob, rig.floorFx);
    this.root.add(rig.root);
    const entity: CharacterEntity = {
      key,
      kind,
      seatId,
      childId,
      family,
      rig,
      shadow: blob,
      pos: { ...spawn },
      target: { ...spawn },
      placement: null,
      mood: "ready_hot",
      speed: kind === "subagent" ? SUBAGENT_WALK_SPEED_TILES : LEAD_WALK_SPEED_TILES,
      sitBlend: 0,
      offscreen: false,
      dragging: false,
      dragPoint: { x: spawn.gx, y: 0, z: spawn.gz },
      air: null,
      settleT: 0,
      slot: 0,
      feet: { x: spawn.gx, y: 0, z: spawn.gz },
      idleFaceDir: null,
      idleVisitAssetId: null,
      waypoints: [],
      subagentDelayS: 0,
      pendingSubagentTarget: null,
      transition: null,
      lightSample: createNeutralLightSample(),
    };
    if (carried) {
      const { facing, back, ...motion } = carried;
      Object.assign(entity, motion);
      rig.setFacing(facing);
      rig.setView(back);
      if (carriedDrag) this.dragKey = key;
      if (this.hasSyncedOnce && kind !== "dock_ghost") this.spawnPuff(entity.pos, 0.6);
    }
    this.entities.set(key, entity);
    this.matricesDirty = true;
    return entity;
  }

  private removeEntity(key: string): void {
    const entity = this.entities.get(key);
    if (!entity) return;
    if (this.dragKey === key) this.dragKey = null;
    entity.rig.destroy();
    entity.shadow.material.dispose();
    entity.shadow.removeFromParent();
    this.entities.delete(key);
  }

  private startDrag(entity: CharacterEntity, point: Vec3): void {
    this.dragKey = entity.key;
    entity.dragging = true;
    entity.air = null;
    entity.settleT = 0;
    entity.rig.resetTransientMotion();
    entity.dragPoint = { ...point };
  }

  private anchorOf(entity: CharacterEntity): CharacterAnchor {
    const rig = entity.rig;
    const headLocal = entity.dragging ? rig.dragHangPx + 0.1 * rig.headTopPx : rig.headTopPx + rig.lift;
    const head = rig.billboardToWorld(0, headLocal, this.scratch);
    return { feet: { ...entity.feet }, headTop: { x: head.x, y: head.y, z: head.z } };
  }

  /** Projected silhouette rect (canvas-local CSS px), shrunk horizontally by `insetX` of its width. */
  private screenRect(
    entity: CharacterEntity,
    project: CharacterFrameContext["project"],
    insetX: number,
  ): { x0: number; y0: number; x1: number; y1: number } | null {
    const b = entity.rig.billboardBounds();
    if (!b) return null;
    let x0 = Infinity;
    let y0 = Infinity;
    let x1 = -Infinity;
    let y1 = -Infinity;
    for (const [lx, ly] of [
      [b.x0, b.y0],
      [b.x1, b.y0],
      [b.x0, b.y1],
      [b.x1, b.y1],
    ] as const) {
      const w = entity.rig.billboardToWorld(lx, ly, this.scratch);
      const p = project(w.x, w.y, w.z);
      if (!p.inFront) return null;
      x0 = Math.min(x0, p.x);
      y0 = Math.min(y0, p.y);
      x1 = Math.max(x1, p.x);
      y1 = Math.max(y1, p.y);
    }
    const inset = (x1 - x0) * insetX;
    return { x0: x0 + inset, y0, x1: x1 - inset, y1 };
  }

  private updateMiniTarget(entity: CharacterEntity, dt: number, reduceMotion: boolean): void {
    const parent = this.entities.get(entity.seatId);
    if (!parent) return;
    const parentGoal =
      parent.placement !== null && !parent.dragging
        ? parent.placement.crewOrigin
        : parent.waypoints.length > 0
          ? parent.waypoints[parent.waypoints.length - 1]!
          : parent.target;
    const plan = planSubagentTarget({
      parentGoal,
      parentDragging: parent.dragging,
      slot: entity.slot,
      currentPos: entity.pos,
      currentTarget: entity.target,
      pendingTarget: entity.pendingSubagentTarget,
      delayS: entity.subagentDelayS,
      dt,
      reduceMotion,
    });
    entity.pendingSubagentTarget = plan.pendingTarget;
    entity.subagentDelayS = plan.delayS;
    if (!plan.changed) return;

    entity.waypoints = [];
    entity.target = plan.target;
    if (reduceMotion) return;

    const travelDist = Math.hypot(plan.target.gx - entity.pos.gx, plan.target.gz - entity.pos.gz);
    if (travelDist > 1.2 && this.idleWorld.walkable.size > 0) {
      const startTile = tileOfPoint(entity.pos);
      const goalTile = tileOfPoint(plan.target);
      const path = findIdleGridPath(startTile, goalTile, this.idleWorld.walkable, this.idleWorld.blocked);
      if (path && path.length > 1) {
        const routed: GridPoint[] = path.slice(1).map((tile) => ({ gx: tile.gx + 0.5, gz: tile.gz + 0.5 }));
        routed[routed.length - 1] = plan.target;
        entity.waypoints = routed;
        entity.target = routed[0]!;
      }
    }
  }

  private otherLeadOccupiedTiles(excludeSeatId: SeatId): Set<string> {
    const occupied = new Set<string>();
    for (const [otherKey, other] of this.entities) {
      if (other.kind !== "lead" || otherKey === excludeSeatId) continue;
      occupied.add(cellKey(Math.floor(other.pos.gx), Math.floor(other.pos.gz)));
    }
    for (const [otherSeatId, pending] of this.pending) {
      if (otherSeatId === excludeSeatId || pending.kind !== "floor") continue;
      occupied.add(cellKey(Math.floor(pending.home.point.gx), Math.floor(pending.home.point.gz)));
    }
    return occupied;
  }

  /**
   * Floor cells a drop of `seatId` must not land on: where other characters stand, their parked drop
   * points, and the cells they are walking to right now.
   */
  landingBlockedCells(seatId: SeatId | null): Set<string> {
    const cells = this.otherLeadOccupiedTiles(seatId ?? "");
    for (const key of this.idlePlanner.reservedCells(seatId)) cells.add(key);
    return cells;
  }

  /** Unified destination safety check: walkable, unoccupied by another seat, and furniture-exempt ONLY for seated station chairs. */
  private isHomeSafeToSnap(seatId: SeatId, home: SeatHome): boolean {
    const homeKey = cellKey(Math.floor(home.point.gx), Math.floor(home.point.gz));
    if (this.idleWorld.walkable.size > 0 && !this.idleWorld.walkable.has(homeKey)) return false;
    if (!hasStationChairForHome(home) && this.idleWorld.blocked.has(homeKey)) return false;
    const otherOccupied = this.otherLeadOccupiedTiles(seatId);
    return !otherOccupied.has(homeKey);
  }

  private snapEntityToSafeHomeOrFallback(seatId: SeatId, entity: CharacterEntity, home: SeatHome): void {
    if (this.isHomeSafeToSnap(seatId, home)) {
      this.snapEntityToHome(entity, home);
      return;
    }
    const otherOccupied = this.otherLeadOccupiedTiles(seatId);
    const curKey = cellKey(Math.floor(entity.pos.gx), Math.floor(entity.pos.gz));
    const curSafe =
      (this.idleWorld.walkable.size === 0 || this.idleWorld.walkable.has(curKey)) &&
      !this.idleWorld.blocked.has(curKey) &&
      !otherOccupied.has(curKey);
    const fallbackPoint = curSafe
      ? { ...entity.pos }
      : findNearestSafeWalkableCell(tileOfPoint(entity.pos), this.idleWorld.walkable, this.idleWorld.blocked, otherOccupied) ??
        { ...entity.pos };
    this.snapEntityToPoint(entity, fallbackPoint);
  }

  private snapEntityToPoint(entity: CharacterEntity, point: GridPoint): void {
    entity.waypoints = [];
    entity.target = { ...point };
    entity.placement = null;
    entity.speed = LEAD_WALK_SPEED_TILES;
    entity.idleFaceDir = null;
    entity.idleVisitAssetId = null;
    entity.pos = { ...point };
    entity.air = null;
    entity.settleT = 0;
    entity.sitBlend = 0;
    entity.feet = { x: point.gx, y: 0, z: point.gz };
    entity.rig.resetTransientMotion();
    this.anyMoved = true;
    this.pendingMoved = true;
    this.matricesDirty = true;
  }

  private snapEntityToHome(entity: CharacterEntity, home: SeatHome): void {
    entity.waypoints = [];
    entity.target = { ...home.point };
    entity.placement = home.placement;
    entity.speed = LEAD_WALK_SPEED_TILES;
    entity.idleFaceDir = null;
    entity.idleVisitAssetId = null;
    entity.pos = { ...home.point };
    entity.air = null;
    entity.settleT = 0;
    entity.sitBlend = home.placement ? 1 : 0;
    entity.feet = { x: home.point.gx, y: 0, z: home.point.gz };
    entity.rig.resetTransientMotion();
    this.anyMoved = true;
    this.pendingMoved = true;
    this.matricesDirty = true;
  }

  /** Where idle life returns a seat to: her drop point while parked on the floor, else her snapshot home. */
  private idleHomeOf(seatId: SeatId): SeatHome | undefined {
    const pending = this.pending.get(seatId);
    return pending?.kind === "floor" ? pending.home : this.homes.get(seatId);
  }

  private tickIdleLife(dt: number, reduceMotion: boolean, wanderingEnabled: boolean): void {
    const index = this.sceneIndex;
    if (!index) return;
    const inputs: IdleSeatInput[] = [];
    for (const seat of index.seats) {
      const entity = this.entities.get(seat.seatId);
      const home = this.idleHomeOf(seat.seatId);
      if (!entity || !home) continue;
      const runtime = index.runtimesBySeat.get(seat.seatId);
      inputs.push({
        seatId: seat.seatId,
        autonomyMode: seat.autonomyMode,
        lifecycleState: seat.lifecycleState,
        userPaused: seat.userAsleep === true || seat.userPaused === true,
        derivedAnimation: entity.mood,
        hasActiveTurn:
          runtime?.activeOperation != null &&
          (runtime.activeOperation.state === "dispatching" ||
            runtime.activeOperation.state === "accepted" ||
            runtime.activeOperation.state === "cancelling"),
        hasPendingApproval: (runtime?.pendingApprovals.length ?? 0) > 0,
        hasManualFloorOverride: this.pending.get(seat.seatId)?.kind === "floor",
        isDragging: entity.dragging,
        hasStationChair: hasStationChairForHome(home),
        onOuting: this.outingSeats.has(seat.seatId),
        pos: entity.pos,
        homePoint: home.point,
      });
    }
    const directives = this.idlePlanner.update(dt, inputs, this.idleWorld, {
      reduceMotion,
      pausedForBuild: this.idlePausedForBuild,
      wanderingEnabled,
    });
    for (const [seatId, directive] of directives) {
      const entity = this.entities.get(seatId);
      const home = this.idleHomeOf(seatId);
      if (!entity || !home) continue;
      switch (directive.kind) {
        case "stroll": {
          entity.waypoints = [...directive.waypoints];
          entity.target = entity.waypoints[0] ?? directive.point;
          entity.placement = null;
          entity.speed = LEAD_WALK_SPEED_TILES * directive.speedMultiplier;
          entity.idleFaceDir = directive.faceDir;
          const spot = this.idleWorld.spots.find((s) => s.objectId === directive.objectId) ?? this.idleWorld.errandSpots?.find((s) => s.objectId === directive.objectId);
          entity.idleVisitAssetId =
            spot?.assetId ?? (directive.objectId.startsWith("__seat__:") ? "peer_visit" : null);
          break;
        }
        case "return_home":
          entity.idleVisitAssetId = null;
          if (directive.snap || (reduceMotion && directive.waypoints.length === 0)) {
            this.snapEntityToSafeHomeOrFallback(seatId, entity, home);
          } else {
            entity.waypoints = [...directive.waypoints];
            entity.target = entity.waypoints[0] ?? home.point;
            const lastWp = directive.waypoints[directive.waypoints.length - 1];
            const reachesHome =
              lastWp !== undefined && Math.hypot(lastWp.gx - home.point.gx, lastWp.gz - home.point.gz) <= 0.14;
            entity.placement = reachesHome ? home.placement : null;
            entity.speed = LEAD_WALK_SPEED_TILES * directive.speedMultiplier;
            entity.idleFaceDir = null;
          }
          break;
        case "preempt_home":
          entity.idleVisitAssetId = null;
          if (directive.snap && (reduceMotion || !this.idlePausedForBuild)) {
            const snapDest = directive.waypoints[directive.waypoints.length - 1];
            if (snapDest && Math.hypot(snapDest.gx - home.point.gx, snapDest.gz - home.point.gz) > 0.14) {
              this.snapEntityToPoint(entity, snapDest);
            } else {
              this.snapEntityToSafeHomeOrFallback(seatId, entity, home);
            }
          } else {
            entity.waypoints = [...directive.waypoints];
            entity.target = entity.waypoints[0] ?? { ...entity.pos };
            const lastWp = directive.waypoints[directive.waypoints.length - 1];
            const reachesHome =
              lastWp !== undefined && Math.hypot(lastWp.gx - home.point.gx, lastWp.gz - home.point.gz) <= 0.14;
            entity.placement = reachesHome ? home.placement : null;
            entity.speed = LEAD_WALK_SPEED_TILES;
            entity.idleFaceDir = null;
          }
          break;
        case "none":
          if (!this.idlePlanner.isActive(seatId) && !this.idlePlanner.isReturningHome(seatId)) {
            if (entity.idleFaceDir !== null || entity.idleVisitAssetId !== null) {
              entity.idleFaceDir = null;
              entity.idleVisitAssetId = null;
              entity.speed = LEAD_WALK_SPEED_TILES;
            }
          }
          break;
      }
    }
  }

  /** Resolve Front/Back-3/4 and the mirror for a floor direction against the fixed camera. */
  private faceAlong(rig: RigAnimator, dirX: number, dirZ: number, yaw: number, threshold: { x: number; z: number }): void {
    const screenX = dirX * Math.cos(yaw) - dirZ * Math.sin(yaw);
    const toward = dirX * Math.sin(yaw) + dirZ * Math.cos(yaw);
    if (Math.abs(screenX) > threshold.x) rig.setFacing(screenX > 0 ? 1 : -1);
    if (Math.abs(toward) > threshold.z) rig.setView(toward < 0);
  }

  private updateEntity(
    entity: CharacterEntity,
    ctx: CharacterFrameContext,
    transitionPose: SubagentTransitionPose = STEADY_TRANSITION_POSE,
  ): void {
    const { dt } = ctx;
    const rig = entity.rig;

    if (entity.dragging) {
      const p = entity.dragPoint;
      entity.feet = { ...p };
      rig.root.position.set(p.x, p.y, p.z);
      rig.floorFx.position.set(p.x, ROOM_HEIGHTS.decal * 2, p.z);
      this.placeShadow(entity, p.x, p.z, p.y);
      if (ctx.sampleLight) rig.applyLighting(ctx.sampleLight(entity.feet, entity.lightSample));
      rig.update({
        dt,
        moving: false,
        screenVx: 0,
        screenSpeed: 0,
        station: null,
        mood: entity.mood,
        dragging: true,
        reduceMotion: ctx.reduceMotion,
        freezeSprings: ctx.reduceMotion,
        visit: null,
      });
      return;
    }

    const prevGx = entity.pos.gx;
    const prevGz = entity.pos.gz;
    let moving = false;
    let teleported = false;
    let screenVx = 0;
    let screenSpeed = 0;
    let height = 0;
    let groundX = entity.pos.gx;
    let groundZ = entity.pos.gz;
    const dgx = entity.target.gx - entity.pos.gx;
    const dgz = entity.target.gz - entity.pos.gz;
    const dist = Math.hypot(dgx, dgz);

    if (entity.air) {
      // Post-drop fall straight down onto the landing point.
      const air = entity.air;
      air.velocity += DROP_GRAVITY * dt;
      air.height -= air.velocity * dt;
      rig.setFallStretch(air.velocity / 6);
      if (air.height <= 0) {
        entity.air = null;
        rig.setFallStretch(0);
        rig.triggerLand(clamp(air.startHeight / 1.2, 0.35, 1));
        this.spawnPuff(entity.pos, entity.kind === "subagent" ? 0.6 : 1);
      } else {
        height = air.height;
        // Arc from the release point onto the landing point (a straight drop when they coincide).
        const t = 1 - air.height / Math.max(1e-3, air.startHeight);
        const e = t * t * (3 - 2 * t);
        groundX = air.from.gx + (entity.pos.gx - air.from.gx) * e;
        groundZ = air.from.gz + (entity.pos.gz - air.from.gz) * e;
      }
      this.anyMoved = true;
    } else if (entity.settleT > 0) {
      rig.setFallStretch(0);
      entity.settleT = Math.max(0, entity.settleT - dt);
    } else if (ctx.reduceMotion || dist > TELEPORT_TILES) {
      rig.setFallStretch(0);
      const finalTarget = entity.waypoints.length > 0 ? entity.waypoints[entity.waypoints.length - 1]! : entity.target;
      entity.waypoints = [];
      entity.target = { ...finalTarget };
      if (Math.hypot(finalTarget.gx - entity.pos.gx, finalTarget.gz - entity.pos.gz) > 1e-4) {
        this.anyMoved = true;
        teleported = true;
      }
      entity.pos = { ...finalTarget };
    } else if (entity.waypoints.length > 0) {
      rig.setFallStretch(0);
      const stepped = stepIdleWaypointsFrame(entity.pos, entity.waypoints, entity.speed, dt);
      entity.pos = stepped.pos;
      if (stepped.target) entity.target = stepped.target;
      if (stepped.moving && stepped.lastDir) {
        moving = true;
        this.faceAlong(rig, stepped.lastDir.gx, stepped.lastDir.gz, CAMERA_YAW, { x: 0.15, z: 0.3 });
      }
    } else if (dist > 0.06) {
      rig.setFallStretch(0);
      // Hurry a little on long trips (e.g. walking home from a far-away drop).
      const speed = entity.speed * clamp(dist / 5, 1, 2.2);
      const step = Math.min(dist, speed * dt);
      const nx = dgx / dist;
      const nz = dgz / dist;
      entity.pos = { gx: entity.pos.gx + nx * step, gz: entity.pos.gz + nz * step };
      this.faceAlong(rig, nx, nz, CAMERA_YAW, { x: 0.15, z: 0.3 });
      moving = true;
    } else {
      entity.pos = { ...entity.target };
    }

    if (teleported) {
      rig.resetTransientMotion();
    } else if (moving && Number.isFinite(dt) && dt > 1e-6) {
      const movedGx = entity.pos.gx - prevGx;
      const movedGz = entity.pos.gz - prevGz;
      const movedTiles = Math.hypot(movedGx, movedGz);
      // Project actual frame floor displacement through the fixed 2:1 iso camera (independent of zoom),
      // skipping single-frame teleport jumps so gait phase never spikes.
      if (movedTiles > 1e-5 && movedTiles <= TELEPORT_JUMP_TILES) {
        const delta = gridDeltaToScreen(movedGx, movedGz, this.deps.proj);
        const effDt = Math.min(dt, 0.25);
        screenVx = delta.x / effDt;
        screenSpeed = Math.hypot(delta.x, delta.y) / effDt;
      } else {
        moving = false;
        if (movedTiles > TELEPORT_JUMP_TILES) rig.resetTransientMotion();
      }
    }

    if (moving) this.anyMoved = true;
    const grounded = entity.air === null && entity.settleT <= 0;
    const arrived =
      grounded &&
      !moving &&
      entity.waypoints.length === 0 &&
      Math.hypot(entity.target.gx - entity.pos.gx, entity.target.gz - entity.pos.gz) <= 0.06;
    const atStation = arrived && entity.placement !== null && entity.kind === "lead";
    if (atStation && entity.placement) {
      const f = entity.placement.faceDir;
      this.faceAlong(rig, f.gx, f.gz, CAMERA_YAW, { x: 0.02, z: 0.02 });
    } else if (arrived && entity.idleFaceDir !== null && entity.kind === "lead") {
      this.faceAlong(rig, entity.idleFaceDir.gx, entity.idleFaceDir.gz, CAMERA_YAW, { x: 0.05, z: 0.05 });
    } else if ((arrived || !grounded) && !ctx.reduceMotion) {
      rig.setView(false);
    }
    entity.sitBlend = expSmooth(entity.sitBlend, atStation ? 1 : 0, 10, dt);

    if (!entity.air) {
      groundX = entity.pos.gx;
      groundZ = entity.pos.gz;
    }
    // Sit offsets are authored in iso px: lift maps through the exact vertical scale, side along screen-right.
    const sit = entity.placement?.sitOffsetPx ?? { x: 0, y: 0 };
    const sitLift = (-sit.y / this.elevPpu) * entity.sitBlend;
    const sitSide = (sit.x / this.ppu) * entity.sitBlend;
    const fx = groundX + Math.cos(CAMERA_YAW) * sitSide;
    const fz = groundZ - Math.sin(CAMERA_YAW) * sitSide;
    const tie = viewRayShift(deterministicTieOffset(entity.key), this.deps.proj);
    const rx = fx + tie.x;
    const ry = height + sitLift + transitionPose.liftUnits + tie.y;
    const rz = fz + tie.z;
    entity.feet = { x: rx, y: ry, z: rz };
    rig.root.position.set(rx, ry, rz);
    rig.root.scale.setScalar(transitionPose.scale);
    rig.floorFx.position.set(groundX, ROOM_HEIGHTS.decal * 2, groundZ);

    const headWorldY = entity.feet.y + (rig.headTopPx + rig.lift) / this.elevPpu;
    const pf = ctx.project(rx, ry, rz);
    const ph = ctx.project(rx, headWorldY, rz);
    const margin = 160;
    const { width, height: vh } = ctx.viewport;
    entity.offscreen =
      !pf.inFront ||
      Math.max(pf.x, ph.x) < -margin ||
      Math.min(pf.x, ph.x) > width + margin ||
      Math.max(pf.y, ph.y) < -margin ||
      Math.min(pf.y, ph.y) > vh + margin;
    const awakeForErrand =
      entity.kind === "lead" &&
      entity.mood === "idle_sleeping" &&
      (moving || this.idlePlanner.isOnErrand(entity.seatId));
    const effectiveMood: DerivedAnimationState = awakeForErrand ? "ready_hot" : entity.mood;
    // Skip heavy rig animation & light sampling for off-screen grounded characters (locomotion above still advances on time).
    const skipOffscreenVisuals = entity.offscreen && grounded;
    if (!skipOffscreenVisuals) {
      if (ctx.sampleLight) rig.applyLighting(ctx.sampleLight(entity.feet, entity.lightSample));
      const errandWorkStyle =
        arrived && !atStation && entity.kind === "lead"
          ? errandWorkStyleForAsset(entity.idleVisitAssetId)
          : null;
      const stationPose =
        atStation && entity.placement
          ? { seatedPose: entity.placement.seatedPose, workStyle: entity.placement.workStyle }
          : errandWorkStyle !== null
            ? { seatedPose: false, workStyle: errandWorkStyle }
            : null;
      const visit =
        arrived && !atStation && errandWorkStyle === null && entity.kind === "lead" && entity.idleVisitAssetId !== null && entity.idleVisitAssetId !== "peer_visit"
          ? (this.visitOverrides.get(entity.seatId) ?? visitKindForAsset(entity.idleVisitAssetId))
          : null;
      if (entity.kind === "lead") rig.setPlayCue(visit === "play" ? (this.playCues.get(entity.seatId) ?? null) : null);
      const rigMood: DerivedAnimationState =
        errandWorkStyle !== null && this.idlePlanner.isOnErrand(entity.seatId)
          ? "running_turn"
          : effectiveMood;
      rig.update({
        dt,
        moving,
        screenVx,
        screenSpeed,
        station: stationPose,
        mood: rigMood,
        dragging: false,
        reduceMotion: ctx.reduceMotion,
        freezeSprings: shouldFreezeSprings({ reduceMotion: ctx.reduceMotion, offscreen: entity.offscreen, state: rigMood }),
        visit,
        visibilityAlpha: transitionPose.alpha,
      });
      rig.setDepthOrder(rx + rz);
      this.placeShadow(entity, groundX, groundZ, height + transitionPose.liftUnits + rig.lift / this.elevPpu, transitionPose.alpha);
    }
  }

  /** Contact shadow on the floor under `(x, z)`, shrinking and fading with height above it. */
  private placeShadow(entity: CharacterEntity, x: number, z: number, height: number, alpha = 1): void {
    const k = entity.rig.rigScale / 0.49;
    const shrink = 1 - 0.55 * Math.min(1, height / 1.4);
    const size = 0.78 * k * shrink * Math.max(0.35, alpha);
    entity.shadow.position.set(x, ROOM_HEIGHTS.decal * 1.4, z);
    entity.shadow.scale.set(size, size * 0.8, 1);
    entity.shadow.material.opacity = this.deps.shadow.alpha * 1.6 * (1 - 0.45 * Math.min(1, height / 1.4)) * clamp(alpha, 0, 1);
  }

  private spawnPuff(point: GridPoint, scale: number): void {
    const mesh = new Mesh(new RingGeometry(0.2 * scale, 0.32 * scale, 32), floorMaterial({ color: this.deps.palette.parchmentElevated, opacity: 0.7 }));
    mesh.rotation.x = -Math.PI / 2;
    mesh.position.set(point.gx, ROOM_HEIGHTS.decal * 2.5, point.gz);
    mesh.renderOrder = FLOOR_ORDER.puff;
    mesh.raycast = () => undefined;
    this.groundRoot.add(mesh);
    this.puffs.push({ mesh, age: 0 });
  }

  private drawFloorFx(ctx: CharacterFrameContext): void {
    const { palette } = this.deps;
    const pulse = ctx.reduceMotion ? 0.8 : 0.65 + 0.35 * Math.sin(this.clock * 3.6);
    const y = ROOM_HEIGHTS.decal * 2;

    // Selection rings (one Lead + one mini-chibi at most).
    let ringIndex = 0;
    let dotIndex = 0;
    for (const entity of this.entities.values()) {
      if (entity.dragging || entity.transition?.phase === "exiting" || !entity.rig.root.visible) continue;
      const selected = (entity.kind === "lead" && entity.seatId === this.selectedSeatId) || entity.key === this.selectedChildKey;
      const slot = selected ? this.selectionRings[ringIndex] : undefined;
      if (slot) {
        ringIndex += 1;
        const k = entity.rig.rigScale / 0.49;
        slot.ring.visible = true;
        slot.fill.visible = true;
        slot.ring.position.set(entity.pos.gx, y + 0.002, entity.pos.gz);
        slot.fill.position.set(entity.pos.gx, y + 0.001, entity.pos.gz);
        slot.ring.scale.setScalar(k);
        slot.fill.scale.setScalar(k);
        slot.ring.material.opacity = pulse;
        slot.fill.material.opacity = 0.16 * pulse;
      }
      if (entity.kind !== "subagent") continue;
      const parent = this.entities.get(entity.seatId);
      if (!parent || parent.dragging) continue;
      const tetherAlpha = entity.mood === "idle_sleeping" ? 0.32 : 0.6;
      for (let i = 1; i <= 3; i += 1) {
        const t = i / 4;
        let dot = this.tetherDots[dotIndex];
        if (!dot) {
          dot = this.floorMesh(new CircleGeometry(0.03, 12), palette.goldHi, FLOOR_ORDER.ring + 0.75);
          this.tetherDots.push(dot);
        }
        dotIndex += 1;
        dot.visible = true;
        dot.material.opacity = tetherAlpha;
        dot.position.set(parent.pos.gx + (entity.pos.gx - parent.pos.gx) * t, y, parent.pos.gz + (entity.pos.gz - parent.pos.gz) * t);
      }
    }
    for (let i = ringIndex; i < this.selectionRings.length; i += 1) {
      const slot = this.selectionRings[i];
      if (slot) {
        slot.ring.visible = false;
        slot.fill.visible = false;
      }
    }
    for (let i = dotIndex; i < this.tetherDots.length; i += 1) {
      const dot = this.tetherDots[i];
      if (dot) dot.visible = false;
    }

    // Drop-target ring under the held character.
    const marker = this.dropMarkerState;
    this.dropMarker.visible = marker !== null;
    this.dropMarkerFill.visible = marker !== null;
    if (marker) {
      const color = marker.tone === "invalid" ? palette.rose : marker.tone === "seat" ? palette.mint : palette.goldHi;
      const s = ctx.reduceMotion ? 1 : 1 + 0.08 * Math.sin(this.clock * 6);
      for (const mesh of [this.dropMarker, this.dropMarkerFill]) {
        mesh.position.set(marker.point.gx, y + 0.003, marker.point.gz);
        mesh.scale.setScalar(s);
        mesh.material.color.setHex(color);
      }
      this.dropMarker.material.opacity = 0.95;
      this.dropMarkerFill.material.opacity = 0.18 + 0.08 * pulse;
    }

    // Landing dust puffs.
    this.puffs = this.puffs.filter((puff) => {
      puff.age += ctx.dt;
      const t = puff.age / PUFF_LIFE_S;
      if (t >= 1 || ctx.reduceMotion) {
        disposeObject3D(puff.mesh);
        return false;
      }
      puff.mesh.scale.setScalar(1 + t * 1.4);
      puff.mesh.material.opacity = 0.7 * (1 - t);
      return true;
    });
  }
}
