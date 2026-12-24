/**
 * Pure, deterministic planner for Cozy Idle Life strolls with 4-neighbor BFS grid pathfinding:
 *
 * - Only seats with `autonomyMode === "living"`, active & unpaused, `derivedAnimation === "ready_hot"`,
 *   zero active turns, zero pending approvals, no manual floor drag override, and not currently dragged
 *   are eligible (and never when `reduceMotion` or Build Mode pause is active).
 * - Builds ONE single BFS reachability map per destination selection (`computeIdleReachabilityMap`)
 *   so large 64x64 rooms with hundreds of decor spots plan in milliseconds.
 * - Routes outbound strolls, normal returns, AND work/approval-preempted returns through exact
 *   center-arrival 4-neighbor orthogonal waypoints (`WAYPOINT_CENTER_EPSILON = 0.03`), arbitrating
 *   next-cell transit claims across ALL seats per tick so two seats never claim the same cell.
 * - Keeps work/approval-preempted returns under live per-tick occupancy validation (reacting
 *   immediately when a manual floor companion lands on the next tile) and restricts goal exemption
 *   strictly to the seat's own walkable chair cell (stopping at the nearest safe walkable cell if
 *   home is void or occupied by another seat).
 * - An errand (a place the agent asked to walk to) uses the same routing, and may run during a turn.
 * - Stroll destinations are distance weighted (`idleStrollWeight`): props beside her win most picks,
 *   props across the room keep a small chance.
 * - A drop on open floor beside a lounge prop (`requestDropVisit`) walks her to the nearest free spot
 *   and lounges there; she then returns to the drop point, never the desk.
 */
import type {
  AutonomyMode,
  DerivedAnimationState,
  GridCoord,
  ObjectId,
  SeatId,
  SeatLifecycleState,
  TownObject,
} from "@acr/shared-types";

import { cellKey } from "./IsoMath";
import { placementCells } from "./furnitureGeometry";
import type { FurnitureManifest, GridPoint } from "./types";

export const IDLE_STROLL_SPEED_MULTIPLIER = 0.65;
export const IDLE_MIN_WAIT_S = 45;
export const IDLE_MAX_WAIT_S = 75;
export const IDLE_MIN_PAUSE_S = 10;
export const IDLE_MAX_PAUSE_S = 18;
/** Per-seat cooldown (s) after a congestion hold so blocked seats don't run 2 BFS passes every 60Hz frame. */
export const IDLE_REPLAN_COOLDOWN_S = 0.35;
/**
 * Idle strolls favour nearby props: each prop's weight is `1 / (1 + (d / HALF) ^ EXPONENT)`, with `d`
 * the tiles from where she stands to the prop's nearest standing spot. A prop `HALF` tiles away weighs
 * half as much as one right beside her (1 tile: 0.90, 3: 0.50, 6: 0.20, 10: 0.08).
 */
export const IDLE_STROLL_HALF_WEIGHT_TILES = 3;
export const IDLE_STROLL_FALLOFF_EXPONENT = 2;
/** Weight floor, so a prop across a big room keeps a small chance and she does not loop on one corner. */
export const IDLE_STROLL_MIN_WEIGHT = 0.02;
/**
 * A drop on open floor visits a lounge prop whose standing spot is at most this many walking steps
 * (4-neighbour BFS, around obstacles) from where she stands, and within this many tiles of the drop point.
 */
export const DROP_LOUNGE_RADIUS_TILES = 3;
/** How long the visit cued by a drop lasts (later lingering visits use the usual idle pause). */
export const DROP_LOUNGE_DWELL_S = 30;
/** Salt so the stroll pick does not share its hash with the wait that came before it. */
const STROLL_PICK_SALT = 211;
/** How long a character stays at a place she walked to on an errand. */
export const ERRAND_PAUSE_S = 20;
/** Brief visible pause at an intermediate errand stop when another errand is queued right behind it. */
export const ERRAND_CHAIN_DWELL_S = 2;
/** An errand that cannot start (approval open, building, dragged) is dropped after this long. */
export const ERRAND_REQUEST_TTL_S = 20;
const MAX_QUEUED_ERRANDS = 6;
const DYNAMIC_SEAT_SPOT_PREFIX = "__seat__:";
export const WAYPOINT_CENTER_EPSILON = 0.03;
const ARRIVAL_EPSILON_TILES = 0.14;
const MAX_BFS_VISITED = 8192;

/** Decor items that attract idle companions during `"living"` autonomy breaks. */
export const IDLE_LOUNGE_ASSET_IDS: ReadonlySet<string> = new Set([
  "prop_sofa",
  "prop_coffee_bar",
  "prop_arcade",
  "prop_cat_tree",
  "prop_trophy_case",
  "prop_aquarium",
  "prop_vinyl_deck",
  "prop_snack_bar",
  "prop_bulletin_kiosk",
  "prop_cafe",
  "prop_plant",
]);

export interface IdleDecorSpot {
  objectId: ObjectId;
  assetId: string;
  tile: GridCoord;
  point: GridPoint;
  /** Unit direction from `point` toward the decor item's centre. */
  faceDir: GridPoint;
}

export interface IdleWorldContext {
  walkable: ReadonlySet<string>;
  /** Solid furniture & Guild Table footprint cell keys (`cellKey(gx, gz)`). */
  blocked: ReadonlySet<string>;
  spots: readonly IdleDecorSpot[];
  /** Standing spots beside every other object: errand destinations, never picked for idle strolls. */
  errandSpots?: readonly IdleDecorSpot[];
}

export interface IdleSeatInput {
  seatId: SeatId;
  autonomyMode: AutonomyMode;
  lifecycleState?: SeatLifecycleState;
  userPaused: boolean;
  derivedAnimation: DerivedAnimationState;
  hasActiveTurn: boolean;
  hasPendingApproval: boolean;
  hasManualFloorOverride: boolean;
  isDragging: boolean;
  /** True ONLY when the seat's home is a seated station chair (only own chair exempts furniture footprint). */
  hasStationChair?: boolean;
  /** The daemon sent this seat on an outing: no idle stroll of its own starts meanwhile. */
  onOuting?: boolean;
  pos: GridPoint;
  homePoint: GridPoint;
}

export interface IdleUpdateOptions {
  reduceMotion: boolean;
  pausedForBuild?: boolean;
  wanderingEnabled?: boolean;
}

export type IdleSeatDirective =
  | {
      kind: "stroll";
      point: GridPoint;
      waypoints: readonly GridPoint[];
      faceDir: GridPoint;
      objectId: ObjectId;
      tileKey: string;
      speedMultiplier: number;
    }
  | {
      kind: "return_home";
      waypoints: readonly GridPoint[];
      snap: boolean;
      speedMultiplier: number;
    }
  | {
      kind: "preempt_home";
      waypoints: readonly GridPoint[];
      snap: boolean;
    }
  | {
      kind: "none";
    };

export interface IdlePathOptions {
  /** Allow stepping out of `start` even if `start` lies on the seat's own desk-footprint chair tile. */
  allowStartBlocked?: boolean;
  /**
   * Allow stepping into `goal` even if `goal` lies inside furniture (`blocked`), PROVIDED `goal`
   * is still on walkable floor (`walkable.has(goalKey)`) and NOT in `hardBlocked` (other seats).
   */
  allowGoalBlocked?: boolean;
  /** Hard-blocked cells (e.g. other seats' occupied cells) that NEVER get goal exemption. */
  hardBlocked?: ReadonlySet<string>;
}

export interface IdleReachabilityMap {
  readonly startKey: string;
  readonly parent: ReadonlyMap<string, string | null>;
  readonly coordByKey: ReadonlyMap<string, GridCoord>;
}

interface SeatStrollState {
  phase: "at_home" | "visiting" | "returning" | "preempted_returning";
  timerS: number;
  step: number;
  spot: IdleDecorSpot | null;
  lastObjectId: ObjectId | null;
  visitsThisTrip: number;
  /** Remaining tile path (starts with current/anchor tile and ends at destination tile). */
  path: GridCoord[];
  /** Remaining cooldown (s) before re-running BFS after a transient congestion hold. */
  replanCooldownS?: number;
  /** This trip is an errand the agent asked for. */
  errand?: boolean;
  /** True once the seat has reached the current errand destination tile. */
  errandArrived?: boolean;
  /** How long this errand stays at its destination (defaults to `ERRAND_PAUSE_S`). */
  errandDwellS?: number;
  /**
   * Set once a drop beside a lounge prop started a visit: while she stays parked there, a Living seat
   * keeps drifting between the props around her drop point instead of standing frozen.
   */
  dropLinger?: boolean;
}

/**
 * Where an errand goes: beside one of these objects, beside another seat's live position, or back
 * to the seat's own place. `avoidCells` are standing spots the errand must not end on (another
 * project's carpet).
 */
export type ErrandTarget =
  | { kind: "objects"; objectIds: readonly ObjectId[]; avoidCells?: ReadonlySet<string>; dwellS?: number }
  | { kind: "seat"; targetSeatId: SeatId; fallbackObjectId?: ObjectId | null; avoidCells?: ReadonlySet<string>; dwellS?: number }
  | { kind: "home" };

function hashSeatStep(seatId: string, step: number): number {
  let h = 2166136261 ^ Math.imul(step + 1, 2654435761);
  for (let i = 0; i < seatId.length; i += 1) {
    h ^= seatId.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return h >>> 0;
}

function unitInterval(seatId: string, step: number): number {
  return (hashSeatStep(seatId, step) % 10000) / 10000;
}

export function nextIdleWaitS(seatId: SeatId, step: number): number {
  return IDLE_MIN_WAIT_S + unitInterval(seatId, step) * (IDLE_MAX_WAIT_S - IDLE_MIN_WAIT_S);
}

export function nextIdlePauseS(seatId: SeatId, step: number): number {
  return IDLE_MIN_PAUSE_S + unitInterval(seatId, step + 97) * (IDLE_MAX_PAUSE_S - IDLE_MIN_PAUSE_S);
}

/** Strict eligibility gate for cozy idle strolling (Living-only) and work errands (any autonomy mode). */
export function isSeatIdleEligible(seat: IdleSeatInput, reduceMotion: boolean, errand = false): boolean {
  if (reduceMotion) return false;
  if (!errand && seat.autonomyMode !== "living") return false;
  if (seat.lifecycleState === "retired" || seat.userPaused) return false;
  if (
    seat.derivedAnimation !== "ready_hot" &&
    !(errand && (seat.derivedAnimation === "running_turn" || seat.derivedAnimation === "idle_sleeping"))
  ) {
    return false;
  }
  if ((seat.hasActiveTurn && !errand) || seat.hasPendingApproval) return false;
  if (seat.hasManualFloorOverride || seat.isDragging) return false;
  return true;
}

/**
 * Gate for a seat the user parked on open floor (`hasManualFloorOverride`): the lounge visit a drop
 * cues, and the walk back to the drop point. Any autonomy mode (the user asked for it), but only while
 * free: idle (`ready_hot`), no turn, no approval, not paused/retired/held, not on an outing, and never
 * under Reduce Motion, Build Mode or wandering switched off (`suspended`).
 */
export function isSeatDropLoungeEligible(seat: IdleSeatInput, suspended: boolean): boolean {
  if (suspended) return false;
  if (seat.lifecycleState === "retired" || seat.userPaused) return false;
  if (seat.derivedAnimation !== "ready_hot") return false;
  if (seat.hasActiveTurn || seat.hasPendingApproval || seat.isDragging || seat.onOuting === true) return false;
  return true;
}

/** The gate the planner applies: floor-parked seats use the drop gate, everyone else the idle/errand one. */
function isSeatMotionEligible(seat: IdleSeatInput, suspended: boolean, errand: boolean): boolean {
  return seat.hasManualFloorOverride ? isSeatDropLoungeEligible(seat, suspended) : isSeatIdleEligible(seat, suspended, errand);
}

/** Inverse-distance stroll weight (see `IDLE_STROLL_HALF_WEIGHT_TILES`); safe at `d = 0`. */
export function idleStrollWeight(distanceTiles: number): number {
  const scaled = Math.max(0, distanceTiles) / IDLE_STROLL_HALF_WEIGHT_TILES;
  return Math.max(IDLE_STROLL_MIN_WEIGHT, 1 / (1 + scaled ** IDLE_STROLL_FALLOFF_EXPONENT));
}

/**
 * Deterministic distance-weighted stroll pick among reachable `spots`. Weights are per prop (a sofa
 * with six standing spots counts once, like a plant with two), measured to its spot nearest `origin`,
 * and she stands at that nearest spot. The prop she last visited is skipped while another exists.
 */
export function pickWeightedStrollSpot(
  seatId: SeatId,
  step: number,
  lastObjectId: ObjectId | null,
  origin: GridCoord,
  spots: readonly IdleDecorSpot[],
): IdleDecorSpot | null {
  const byObject = new Map<ObjectId, { spot: IdleDecorSpot; dist: number }>();
  for (const spot of spots) {
    const dist = Math.hypot(spot.tile.gx - origin.gx, spot.tile.gz - origin.gz);
    const entry = byObject.get(spot.objectId);
    if (!entry || dist < entry.dist) byObject.set(spot.objectId, { spot, dist });
  }
  let props = [...byObject.values()];
  if (lastObjectId !== null && props.length > 1) props = props.filter((prop) => prop.spot.objectId !== lastObjectId);
  if (props.length === 0) return null;
  const weights = props.map((prop) => idleStrollWeight(prop.dist));
  const total = weights.reduce((sum, w) => sum + w, 0);
  let roll = unitInterval(seatId, step + STROLL_PICK_SALT) * total;
  for (let i = 0; i < props.length; i += 1) {
    roll -= weights[i]!;
    if (roll < 0) return props[i]!.spot;
  }
  return props[props.length - 1]!.spot;
}

const ADJACENT_OFFSETS: ReadonlyArray<readonly [number, number]> = [
  [0, 1],
  [1, 0],
  [0, -1],
  [-1, 0],
];

export function tileOfPoint(point: GridPoint): GridCoord {
  return { gx: Math.floor(point.gx), gz: Math.floor(point.gz) };
}

function tileCenterPoint(tile: GridCoord): GridPoint {
  return { gx: tile.gx + 0.5, gz: tile.gz + 0.5 };
}

/**
 * Build ONE single 4-neighbor BFS reachability tree from `start` over all reachable walkable,
 * unblocked floor cells. Supports O(1) reachability checks across hundreds of candidate spots.
 */
export function computeIdleReachabilityMap(
  start: GridCoord,
  walkable: ReadonlySet<string>,
  blocked: ReadonlySet<string>,
  allowStartBlocked = true,
  maxRadiusTiles?: number,
): IdleReachabilityMap {
  const startKey = cellKey(start.gx, start.gz);
  const parent = new Map<string, string | null>();
  const coordByKey = new Map<string, GridCoord>();

  if (!allowStartBlocked && (!walkable.has(startKey) || blocked.has(startKey))) {
    return { startKey, parent, coordByKey };
  }

  const startCoord: GridCoord = { gx: start.gx, gz: start.gz };
  parent.set(startKey, null);
  coordByKey.set(startKey, startCoord);

  const queue: GridCoord[] = [startCoord];
  let head = 0;
  while (head < queue.length && parent.size < MAX_BFS_VISITED) {
    const current = queue[head]!;
    head += 1;
    const currentKey = cellKey(current.gx, current.gz);

    for (const [dx, dz] of ADJACENT_OFFSETS) {
      const nx = current.gx + dx;
      const nz = current.gz + dz;
      if (maxRadiusTiles !== undefined && Math.max(Math.abs(nx - start.gx), Math.abs(nz - start.gz)) > maxRadiusTiles) {
        continue;
      }
      const nextKey = cellKey(nx, nz);
      if (parent.has(nextKey)) continue;
      if (!walkable.has(nextKey) || blocked.has(nextKey)) continue;

      const nextCoord: GridCoord = { gx: nx, gz: nz };
      parent.set(nextKey, currentKey);
      coordByKey.set(nextKey, nextCoord);
      queue.push(nextCoord);
    }
  }

  return { startKey, parent, coordByKey };
}

/** Reconstruct `[start, ..., targetKey]` from a precomputed `IdleReachabilityMap` (`null` if unreachable). */
export function reconstructReachabilityPath(map: IdleReachabilityMap, targetKey: string): GridCoord[] | null {
  if (!map.parent.has(targetKey)) return null;
  const reversed: GridCoord[] = [];
  let cursor: string | null = targetKey;
  while (cursor !== null) {
    const coord = map.coordByKey.get(cursor);
    if (coord) reversed.push(coord);
    cursor = map.parent.get(cursor) ?? null;
  }
  return reversed.reverse();
}

/**
 * Shortest 4-neighbor (orthogonal, zero corner-clipping) BFS grid path from `start` to `goal`
 * over walkable, unblocked floor tiles.
 * - Every intermediate cell strictly satisfies `walkable.has(key) && !blocked.has(key)` and `!hardBlocked?.has(key)`.
 * - `goal` MUST ALWAYS lie on walkable floor (`walkable.has(goalKey)`) and NEVER in `hardBlocked`
 *   (e.g. another seat's occupied cell); `allowGoalBlocked` only exempts furniture footprints (`blocked`)
 *   for the returning seat's own chair cell!
 */
export function findIdleGridPath(
  start: GridCoord,
  goal: GridCoord,
  walkable: ReadonlySet<string>,
  blocked: ReadonlySet<string>,
  options: IdlePathOptions = {},
): GridCoord[] | null {
  const allowStartBlocked = options.allowStartBlocked ?? true;
  const allowGoalBlocked = options.allowGoalBlocked ?? false;
  const hardBlocked = options.hardBlocked;
  const startKey = cellKey(start.gx, start.gz);
  const goalKey = cellKey(goal.gx, goal.gz);

  if (!walkable.has(goalKey) || hardBlocked?.has(goalKey)) {
    return null;
  }
  if (!allowGoalBlocked && blocked.has(goalKey)) {
    return null;
  }
  if (!allowStartBlocked && (!walkable.has(startKey) || blocked.has(startKey) || hardBlocked?.has(startKey))) {
    return null;
  }
  if (startKey === goalKey) {
    return [{ gx: start.gx, gz: start.gz }];
  }

  const queue: GridCoord[] = [{ gx: start.gx, gz: start.gz }];
  const parent = new Map<string, string | null>([[startKey, null]]);
  const coordByKey = new Map<string, GridCoord>([[startKey, { gx: start.gx, gz: start.gz }]]);

  let head = 0;
  while (head < queue.length && parent.size < MAX_BFS_VISITED) {
    const current = queue[head]!;
    head += 1;
    const currentKey = cellKey(current.gx, current.gz);

    for (const [dx, dz] of ADJACENT_OFFSETS) {
      const nx = current.gx + dx;
      const nz = current.gz + dz;
      const nextKey = cellKey(nx, nz);
      if (parent.has(nextKey)) continue;
      if (!walkable.has(nextKey) || hardBlocked?.has(nextKey)) continue;

      const isGoal = nextKey === goalKey;
      if (!isGoal && blocked.has(nextKey)) continue;
      if (isGoal && !allowGoalBlocked && blocked.has(nextKey)) continue;

      const nextCoord: GridCoord = { gx: nx, gz: nz };
      parent.set(nextKey, currentKey);
      coordByKey.set(nextKey, nextCoord);

      if (isGoal) {
        const reversed: GridCoord[] = [];
        let cursor: string | null = nextKey;
        while (cursor !== null) {
          const coord = coordByKey.get(cursor);
          if (coord) reversed.push(coord);
          cursor = parent.get(cursor) ?? null;
        }
        return reversed.reverse();
      }
      queue.push(nextCoord);
    }
  }

  return null;
}

/**
 * Advance a companion along queued orthogonal waypoints for one frame (`dt` seconds at `speed` tiles/s).
 * Clamps cleanly at each intermediate corner waypoint center (`WAYPOINT_CENTER_EPSILON`) without spending
 * leftover step distance on the outgoing perpendicular leg in the same frame, eliminating L-turn oscillation.
 */
export function stepIdleWaypointsFrame(
  pos: GridPoint,
  waypoints: GridPoint[],
  speed: number,
  dt: number,
): { pos: GridPoint; target: GridPoint | null; moving: boolean; lastDir: GridPoint | null } {
  let cur: GridPoint = { gx: pos.gx, gz: pos.gz };
  let remaining = Math.max(0, speed * dt);
  let moving = false;
  let lastDir: GridPoint | null = null;

  while (remaining > 0 && waypoints.length > 0) {
    const wp = waypoints[0]!;
    const wdx = wp.gx - cur.gx;
    const wdz = wp.gz - cur.gz;
    const wdist = Math.hypot(wdx, wdz);
    if (wdist <= WAYPOINT_CENTER_EPSILON) {
      cur = { gx: wp.gx, gz: wp.gz };
      waypoints.shift();
      // Pause at corner center so the next planner tick cleanly advances to the outgoing leg.
      break;
    }
    const step = Math.min(wdist, remaining);
    const nx = wdx / wdist;
    const nz = wdz / wdist;
    cur = { gx: cur.gx + nx * step, gz: cur.gz + nz * step };
    lastDir = { gx: nx, gz: nz };
    moving = true;
    remaining -= step;
    if (wdist - step <= WAYPOINT_CENTER_EPSILON) {
      cur = { gx: wp.gx, gz: wp.gz };
      waypoints.shift();
      // Stop cleanly at the corner center rather than overshooting onto the outgoing leg.
      break;
    }
    break;
  }

  return { pos: cur, target: waypoints[0] ?? null, moving, lastDir };
}

/** Find the nearest strictly walkable, unblocked, unoccupied safe cell when home/current cell is unavailable. */
function findNearestSafeReturnPath(
  startTile: GridCoord,
  goalTile: GridCoord,
  walkable: ReadonlySet<string>,
  blocked: ReadonlySet<string>,
  hardBlocked: ReadonlySet<string>,
): { path: GridCoord[]; targetPoint: GridPoint } | null {
  const combinedBlocked = new Set<string>(blocked);
  for (const key of hardBlocked) combinedBlocked.add(key);

  const reach = computeIdleReachabilityMap(startTile, walkable, combinedBlocked, true);
  let bestKey: string | null = null;
  let bestDist = Infinity;

  for (const [key, coord] of reach.coordByKey) {
    // Require fallback stop to be strictly walkable, unblocked, and unoccupied!
    if (!walkable.has(key) || combinedBlocked.has(key)) continue;
    const dist = Math.hypot(coord.gx - goalTile.gx, coord.gz - goalTile.gz);
    if (dist < bestDist) {
      bestDist = dist;
      bestKey = key;
    }
  }
  if (!bestKey) return null;
  const path = reconstructReachabilityPath(reach, bestKey);
  const targetCoord = reach.coordByKey.get(bestKey);
  if (!path || !targetCoord) return null;
  return { path, targetPoint: tileCenterPoint(targetCoord) };
}

/** Find ANY nearest strictly walkable, unblocked, unoccupied cell in `walkable` (last-resort safe stop). */
export function findNearestSafeWalkableCell(
  nearTile: GridCoord,
  walkable: ReadonlySet<string>,
  blocked: ReadonlySet<string>,
  hardBlocked: ReadonlySet<string>,
): GridPoint | null {
  let best: GridCoord | null = null;
  let bestDist = Infinity;
  for (const key of walkable) {
    if (blocked.has(key) || hardBlocked.has(key)) continue;
    const [gxStr, gzStr] = key.split(",");
    const gx = Number(gxStr);
    const gz = Number(gzStr);
    if (!Number.isFinite(gx) || !Number.isFinite(gz)) continue;
    const dist = Math.hypot(gx - nearTile.gx, gz - nearTile.gz);
    if (dist < bestDist) {
      bestDist = dist;
      best = { gx, gz };
    }
  }
  return best ? tileCenterPoint(best) : null;
}

/**
 * Convert a 4-neighbor tile path `[start, ..., goal]` into continuous cell-center waypoints
 * ending at `finalPoint` (skipping the start tile when `path.length > 1`).
 */
export function idlePathToWaypoints(path: readonly GridCoord[], finalPoint: GridPoint): GridPoint[] {
  if (path.length <= 1) return [{ ...finalPoint }];
  const out: GridPoint[] = [];
  for (let i = 1; i < path.length - 1; i += 1) {
    const tile = path[i]!;
    out.push({ gx: tile.gx + 0.5, gz: tile.gz + 0.5 });
  }
  out.push({ ...finalPoint });
  return out;
}

/**
 * Collect every walkable, unobstructed floor tile directly adjacent to an interesting lounge/decor
 * piece. Guarantees no returned tile ever lies inside any furniture footprint or Guild Table cell.
 */
export function collectIdleDecorSpots(
  objects: readonly TownObject[],
  furniture: FurnitureManifest,
  walkable: ReadonlySet<string>,
  blocked: ReadonlySet<string>,
): IdleDecorSpot[] {
  return collectSpots(objects.filter((obj) => IDLE_LOUNGE_ASSET_IDS.has(obj.assetId)), furniture, walkable, blocked);
}

/** Same, for every object idle strolls ignore (desks, whiteboards, shelves): errand destinations. */
export function collectErrandSpots(
  objects: readonly TownObject[],
  furniture: FurnitureManifest,
  walkable: ReadonlySet<string>,
  blocked: ReadonlySet<string>,
): IdleDecorSpot[] {
  return collectSpots(objects.filter((obj) => !IDLE_LOUNGE_ASSET_IDS.has(obj.assetId) && obj.kind !== "rug_pod"), furniture, walkable, blocked);
}

function collectSpots(
  objects: readonly TownObject[],
  furniture: FurnitureManifest,
  walkable: ReadonlySet<string>,
  blocked: ReadonlySet<string>,
): IdleDecorSpot[] {
  const spots: IdleDecorSpot[] = [];
  for (const obj of objects) {
    const cells = placementCells(furniture, obj);
    if (cells.length === 0) continue;
    const cx = cells.reduce((sum, c) => sum + c.gx + 0.5, 0) / cells.length;
    const cz = cells.reduce((sum, c) => sum + c.gz + 0.5, 0) / cells.length;
    const seen = new Set<string>();
    for (const cell of cells) {
      for (const [dx, dz] of ADJACENT_OFFSETS) {
        const gx = cell.gx + dx;
        const gz = cell.gz + dz;
        const key = cellKey(gx, gz);
        if (seen.has(key) || !walkable.has(key) || blocked.has(key)) continue;
        seen.add(key);
        const px = gx + 0.5;
        const pz = gz + 0.5;
        const vx = cx - px;
        const vz = cz - pz;
        const len = Math.hypot(vx, vz) || 1;
        spots.push({
          objectId: obj.id,
          assetId: obj.assetId,
          tile: { gx, gz },
          point: { gx: px, gz: pz },
          faceDir: { gx: vx / len, gz: vz / len },
        });
      }
    }
  }
  return spots;
}

function buildSeatSets(
  worldBlocked: ReadonlySet<string>,
  seatId: SeatId,
  seatCurrentTiles: ReadonlyMap<SeatId, string>,
  reservedSpotBySeat: ReadonlyMap<SeatId, string>,
  claimedTransitBySeat: ReadonlyMap<SeatId, string>,
  floorHomeBySeat: ReadonlyMap<SeatId, string>,
): { blocked: Set<string>; hardBlocked: Set<string> } {
  const blocked = new Set<string>(worldBlocked);
  const hardBlocked = new Set<string>();
  // A floor-parked seat's drop point stays hers while she is off lounging, so she can always walk back.
  for (const [otherId, homeKey] of floorHomeBySeat) {
    if (otherId !== seatId) {
      blocked.add(homeKey);
      hardBlocked.add(homeKey);
    }
  }
  for (const [otherId, tileKey] of seatCurrentTiles) {
    if (otherId !== seatId) {
      blocked.add(tileKey);
      hardBlocked.add(tileKey);
    }
  }
  for (const [otherId, spotKey] of reservedSpotBySeat) {
    if (otherId !== seatId) {
      blocked.add(spotKey);
      hardBlocked.add(spotKey);
    }
  }
  for (const [otherId, transitKey] of claimedTransitBySeat) {
    if (otherId !== seatId) {
      blocked.add(transitKey);
      hardBlocked.add(transitKey);
    }
  }
  return { blocked, hardBlocked };
}

function isAlignedOnOutgoingLeg(pos: GridPoint, corner: GridCoord, outgoing: GridCoord): boolean {
  const cx = corner.gx + 0.5;
  const cz = corner.gz + 0.5;
  const ox = outgoing.gx + 0.5;
  const oz = outgoing.gz + 0.5;
  if (outgoing.gx === corner.gx) {
    if (Math.abs(pos.gx - cx) > WAYPOINT_CENTER_EPSILON) return false;
    const lo = Math.min(cz, oz) - WAYPOINT_CENTER_EPSILON;
    const hi = Math.max(cz, oz) + WAYPOINT_CENTER_EPSILON;
    return pos.gz >= lo && pos.gz <= hi;
  }
  if (outgoing.gz === corner.gz) {
    if (Math.abs(pos.gz - cz) > WAYPOINT_CENTER_EPSILON) return false;
    const lo = Math.min(cx, ox) - WAYPOINT_CENTER_EPSILON;
    const hi = Math.max(cx, ox) + WAYPOINT_CENTER_EPSILON;
    return pos.gx >= lo && pos.gx <= hi;
  }
  return false;
}

/**
 * Exact center-arrival path advancement & validation:
 * - Advances past `path[startIdx]` into `path[startIdx + 1]` once the companion reaches `path[startIdx + 1]`'s
 *   exact center (`dist <= WAYPOINT_CENTER_EPSILON`) OR is already orthogonally aligned on the outgoing leg
 *   `path[startIdx + 1] -> path[startIdx + 2]` (preventing both early corner cutting AND L-turn oscillation!).
 * - Strictly validates EVERY remaining cell INCLUDING 1-cell cached routes against `walkable`, `hardBlocked`
 *   (other seats), and `blocked` (furniture, exempting ONLY `allowGoalBlocked` for a seat's own chair).
 */
function trimAndValidatePath(
  path: readonly GridCoord[],
  pos: GridPoint,
  goalTile: GridCoord,
  walkable: ReadonlySet<string>,
  blocked: ReadonlySet<string>,
  hardBlocked: ReadonlySet<string>,
  allowGoalBlocked: boolean,
): GridCoord[] | null {
  if (path.length === 0) return null;
  const last = path[path.length - 1]!;
  if (last.gx !== goalTile.gx || last.gz !== goalTile.gz) return null;

  let startIdx = 0;
  // Advance past waypoints whose exact center has been reached (or whose outgoing orthogonal leg is already entered).
  while (startIdx + 1 < path.length) {
    const next = path[startIdx + 1]!;
    const distToNextCenter = Math.hypot(pos.gx - (next.gx + 0.5), pos.gz - (next.gz + 0.5));
    const afterNext = startIdx + 2 < path.length ? path[startIdx + 2]! : null;
    if (
      distToNextCenter <= WAYPOINT_CENTER_EPSILON ||
      (afterNext !== null && isAlignedOnOutgoingLeg(pos, next, afterNext))
    ) {
      startIdx += 1;
    } else {
      break;
    }
  }

  // Verify the companion is still inside `path[startIdx]` or cleanly crossing into `path[startIdx + 1]`.
  const currentTile = tileOfPoint(pos);
  const anchor = path[startIdx]!;
  const nextTile = startIdx + 1 < path.length ? path[startIdx + 1]! : null;
  const inAnchor = currentTile.gx === anchor.gx && currentTile.gz === anchor.gz;
  const inNext = nextTile !== null && currentTile.gx === nextTile.gx && currentTile.gz === nextTile.gz;
  if (!inAnchor && !inNext) return null;

  const remaining = path.slice(startIdx);
  // Always validate the destination cell (even on a 1-cell cached route!) plus every intermediate cell.
  const goalCell = remaining[remaining.length - 1]!;
  const goalKey = cellKey(goalCell.gx, goalCell.gz);
  if (!walkable.has(goalKey) || hardBlocked.has(goalKey)) return null;
  if (!allowGoalBlocked && blocked.has(goalKey)) return null;

  for (let i = 1; i < remaining.length - 1; i += 1) {
    const t = remaining[i]!;
    const key = cellKey(t.gx, t.gz);
    if (!walkable.has(key) || hardBlocked.has(key) || blocked.has(key)) return null;
  }
  return remaining;
}

export class IdleLifePlanner {
  private readonly states = new Map<SeatId, SeatStrollState>();
  private readonly errands = new Map<SeatId, Array<{ target: ErrandTarget; ttlS: number }>>();
  private readonly arrivedErrands = new Set<SeatId>();
  private readonly dropVisitRequests = new Set<SeatId>();

  /**
   * The user just parked this seat on open floor. On the next update, if she is free and a lounge
   * prop's standing spot lies within `DROP_LOUNGE_RADIUS_TILES` of the drop point (her `homePoint`
   * now), she walks to the nearest free one and lounges there; otherwise she simply stays put. The
   * request never waits: busy, paused or suspended seats just stay where they were dropped.
   */
  requestDropVisit(seatId: SeatId): void {
    this.dropVisitRequests.add(seatId);
  }

  /** Standing cells other seats are walking to right now: visit destinations and the ends of walks home. */
  reservedCells(excludeSeatId: SeatId | null): Set<string> {
    const cells = new Set<string>();
    for (const [seatId, st] of this.states) {
      if (seatId === excludeSeatId) continue;
      if (st.phase === "visiting" && st.spot) {
        cells.add(cellKey(st.spot.tile.gx, st.spot.tile.gz));
      } else if ((st.phase === "returning" || st.phase === "preempted_returning") && st.path.length > 0) {
        const dest = st.path[st.path.length - 1]!;
        cells.add(cellKey(dest.gx, dest.gz));
      }
    }
    return cells;
  }

  /** The agent asked to walk somewhere; queued sequentially so rapid moves play out in order. */
  requestErrand(seatId: SeatId, target: ErrandTarget): void {
    const queue = this.errands.get(seatId) ?? [];
    if (queue.length >= MAX_QUEUED_ERRANDS) queue.shift();
    queue.push({ target, ttlS: ERRAND_REQUEST_TTL_S });
    this.errands.set(seatId, queue);
  }

  /** Seats that just reached an errand destination on the most recent update tick. */
  takeArrivedErrands(): SeatId[] {
    if (this.arrivedErrands.size === 0) return [];
    const arrived = [...this.arrivedErrands];
    this.arrivedErrands.clear();
    return arrived;
  }

  /** True while the seat has an active errand walk in progress (not yet arrived) or queued. */
  isWalkingToErrand(seatId: SeatId): boolean {
    const queued = this.errands.get(seatId);
    if (queued && queued.length > 0) return true;
    const state = this.states.get(seatId);
    return state?.errand === true && state.phase === "visiting" && state.errandArrived !== true;
  }

  /** True while the current trip (or the walk back from it) is an errand. */
  isOnErrand(seatId: SeatId): boolean {
    const state = this.states.get(seatId);
    return state?.errand === true && (state.phase === "visiting" || state.phase === "returning");
  }

  /** True while the seat is actively strolling to a decor spot or casually strolling back to its desk. */
  isActive(seatId: SeatId): boolean {
    const phase = this.states.get(seatId)?.phase;
    return phase === "visiting" || phase === "returning";
  }

  /** True while the seat is returning home (either casually or under live work/approval preemption). */
  isReturningHome(seatId: SeatId): boolean {
    const phase = this.states.get(seatId)?.phase;
    return phase === "returning" || phase === "preempted_returning";
  }

  /** Transition an actively strolling seat into live-validated preempted return (used on snapshot work/approval start). */
  preemptSeatToReturn(seatId: SeatId): void {
    const existing = this.states.get(seatId);
    if (!existing) return;
    if (existing.phase === "visiting" || existing.phase === "returning") {
      existing.phase = "preempted_returning";
      existing.spot = null;
      existing.path = [];
      existing.visitsThisTrip = 0;
      existing.step += 1;
      existing.timerS = nextIdleWaitS(seatId, existing.step);
    }
  }

  /** Transition a seat parked away from home (e.g. at a safe fallback cell) into `preempted_returning` so BFS routes it home safely. */
  markSeatNeedsReturn(seatId: SeatId): void {
    const existing = this.states.get(seatId);
    if (!existing) {
      this.states.set(seatId, {
        phase: "preempted_returning",
        timerS: nextIdleWaitS(seatId, 0),
        step: 0,
        spot: null,
        lastObjectId: null,
        visitsThisTrip: 0,
        path: [],
      });
      return;
    }
    if (existing.phase !== "preempted_returning") {
      existing.phase = "preempted_returning";
      existing.spot = null;
      existing.path = [];
      existing.visitsThisTrip = 0;
    }
  }

  /** Immediately clear any active stroll or return state for a seat (e.g. on drag start or station change). */
  cancelSeat(seatId: SeatId): void {
    this.errands.delete(seatId);
    this.dropVisitRequests.delete(seatId);
    const existing = this.states.get(seatId);
    if (!existing) return;
    existing.phase = "at_home";
    existing.spot = null;
    existing.path = [];
    existing.replanCooldownS = 0;
    existing.visitsThisTrip = 0;
    existing.dropLinger = false;
    existing.step += 1;
    existing.timerS = nextIdleWaitS(seatId, existing.step);
  }

  /** Remove all tracked seat states. */
  clear(): void {
    this.states.clear();
    this.errands.clear();
    this.dropVisitRequests.clear();
  }

  /** Advance idle stroll timers and emit per-seat BFS-routed, transit-arbitrated locomotion directives. */
  update(
    dt: number,
    seats: readonly IdleSeatInput[],
    world: IdleWorldContext,
    options: IdleUpdateOptions,
  ): Map<SeatId, IdleSeatDirective> {
    const reduceMotion = options.reduceMotion;
    const pausedForBuild = options.pausedForBuild ?? false;
    const wanderingDisabled = options.wanderingEnabled === false;
    const globalSuspended = reduceMotion || pausedForBuild || wanderingDisabled;

    const directives = new Map<SeatId, IdleSeatDirective>();
    const aliveIds = new Set<SeatId>();
    const seatCurrentTiles = new Map<SeatId, string>();
    const seatPosById = new Map<SeatId, GridPoint>();
    const reservedSpotBySeat = new Map<SeatId, string>();
    const floorHomeBySeat = new Map<SeatId, string>();
    /** Next-cell transit claims shared across ALL seats in this frame so no two seats claim the same transit cell. */
    const claimedTransitBySeat = new Map<SeatId, string>();

    for (const seat of seats) {
      aliveIds.add(seat.seatId);
      seatPosById.set(seat.seatId, seat.pos);
      const currentTile = cellKey(Math.floor(seat.pos.gx), Math.floor(seat.pos.gz));
      seatCurrentTiles.set(seat.seatId, currentTile);
      if (seat.hasManualFloorOverride) {
        floorHomeBySeat.set(seat.seatId, cellKey(Math.floor(seat.homePoint.gx), Math.floor(seat.homePoint.gz)));
      }
      const st = this.states.get(seat.seatId);
      if (st?.phase === "visiting" && st.spot && isSeatMotionEligible(seat, globalSuspended, st.errand === true)) {
        reservedSpotBySeat.set(seat.seatId, cellKey(st.spot.tile.gx, st.spot.tile.gz));
      } else if ((st?.phase === "returning" || st?.phase === "preempted_returning") && st.path.length > 0) {
        // The end of a walk home is hers (same cells `reservedCells()` reports); only other seats avoid it.
        const dest = st.path[st.path.length - 1]!;
        reservedSpotBySeat.set(seat.seatId, cellKey(dest.gx, dest.gz));
      }
    }

    for (const seatId of [...this.states.keys()]) {
      if (!aliveIds.has(seatId)) this.states.delete(seatId);
    }
    for (const seatId of [...this.dropVisitRequests]) {
      if (!aliveIds.has(seatId)) this.dropVisitRequests.delete(seatId);
    }
    for (const [seatId, queue] of this.errands) {
      if (!aliveIds.has(seatId)) {
        this.errands.delete(seatId);
        continue;
      }
      const st = this.states.get(seatId);
      // Do not burn TTL on queued follow-up moves while the seat is actively walking its current errand.
      const activelyWalking = st?.errand === true && st.phase === "visiting" && st.errandArrived !== true;
      if (!activelyWalking) {
        for (const item of queue) item.ttlS -= dt;
      }
      const kept = queue.filter((item) => item.ttlS > 0);
      if (kept.length === 0) this.errands.delete(seatId);
      else this.errands.set(seatId, kept);
    }

    const errandSpots = world.errandSpots ?? [];
    const spotLookup = new Set<string>();
    for (const s of world.spots) spotLookup.add(`${s.objectId}@${cellKey(s.tile.gx, s.tile.gz)}`);
    for (const s of errandSpots) spotLookup.add(`${s.objectId}@${cellKey(s.tile.gx, s.tile.gz)}`);

    const claimNextCellForPath = (seatId: SeatId, path: readonly GridCoord[], currentKey: string): void => {
      const next = path.length > 1 ? path[1]! : path[0];
      claimedTransitBySeat.set(seatId, next ? cellKey(next.gx, next.gz) : currentKey);
    };

    /** Plan or hold a safe return route (exempts furniture ONLY for the seat's own chair; stops at a safe walkable & unoccupied cell if home is unavailable). */
    const resolveReturnRoute = (
      seat: IdleSeatInput,
      state: SeatStrollState,
      currentTile: GridCoord,
      homeTile: GridCoord,
      blocked: ReadonlySet<string>,
      hardBlocked: ReadonlySet<string>,
    ): { waypoints: GridPoint[]; snap: boolean; reachedSafeStop: boolean } => {
      const currentKey = cellKey(currentTile.gx, currentTile.gz);
      const homeKey = cellKey(homeTile.gx, homeTile.gz);
      const allowHomeFurniture = seat.hasStationChair === true;

      // 1. Keep existing path if still valid against live occupancy, walkability & transit claims.
      let route = trimAndValidatePath(
        state.path,
        seat.pos,
        homeTile,
        world.walkable,
        blocked,
        hardBlocked,
        allowHomeFurniture,
      );
      if (!route) {
        route = findIdleGridPath(currentTile, homeTile, world.walkable, blocked, {
          allowStartBlocked: true,
          allowGoalBlocked: allowHomeFurniture,
          hardBlocked,
        });
      }
      if (route) {
        state.path = route;
        // Reserve the destination this very tick, so a seat planned after her cannot claim it (own seat is exempt).
        reservedSpotBySeat.set(seat.seatId, homeKey);
        claimNextCellForPath(seat.seatId, route, currentKey);
        return { waypoints: idlePathToWaypoints(route, seat.homePoint), snap: false, reachedSafeStop: false };
      }

      // 2. If home itself is valid & unoccupied and blocked only by transient transit claims or another seat
      // standing in the corridor, HOLD safely in place!
      const staticHardBlocked = new Set<string>();
      for (const [otherId, tileKey] of seatCurrentTiles) {
        if (otherId !== seat.seatId) {
          staticHardBlocked.add(tileKey);
        }
      }
      const homeSafeToEnter =
        world.walkable.has(homeKey) &&
        !staticHardBlocked.has(homeKey) &&
        (allowHomeFurniture || !world.blocked.has(homeKey));

      if (homeSafeToEnter) {
        const furnitureOnlyHomePath = findIdleGridPath(currentTile, homeTile, world.walkable, world.blocked, {
          allowStartBlocked: true,
          allowGoalBlocked: allowHomeFurniture,
        });
        if (furnitureOnlyHomePath) {
          state.path = [];
          claimedTransitBySeat.set(seat.seatId, currentKey);
          return { waypoints: [{ ...seat.pos }], snap: false, reachedSafeStop: false };
        }
      }

      // 3. Home tile is void, occupied by another seat, blocked by furniture (for unseated home), or walled off!
      // NEVER enter a void, occupied cell, or non-chair furniture cell: stop at a strictly walkable & unoccupied safe cell.
      const safeFallback = findNearestSafeReturnPath(currentTile, homeTile, world.walkable, blocked, hardBlocked);
      if (!homeSafeToEnter) {
        if (safeFallback && safeFallback.path.length > 1) {
          const destCoord = safeFallback.path[safeFallback.path.length - 1]!;
          state.path = safeFallback.path;
          reservedSpotBySeat.set(seat.seatId, cellKey(destCoord.gx, destCoord.gz));
          claimNextCellForPath(seat.seatId, safeFallback.path, currentKey);
          return {
            waypoints: idlePathToWaypoints(safeFallback.path, safeFallback.targetPoint),
            snap: false,
            reachedSafeStop: false,
          };
        }
        state.path = [];
        if (world.walkable.has(currentKey) && !world.blocked.has(currentKey) && !staticHardBlocked.has(currentKey)) {
          claimedTransitBySeat.set(seat.seatId, currentKey);
          return { waypoints: [tileCenterPoint(currentTile)], snap: false, reachedSafeStop: true };
        }
        const nearestSafe = findNearestSafeWalkableCell(currentTile, world.walkable, blocked, hardBlocked);
        if (nearestSafe) {
          const safeTile = tileOfPoint(nearestSafe);
          claimedTransitBySeat.set(seat.seatId, cellKey(safeTile.gx, safeTile.gz));
          return { waypoints: [nearestSafe], snap: true, reachedSafeStop: true };
        }
        return { waypoints: [{ ...seat.pos }], snap: false, reachedSafeStop: true };
      }

      // Home itself is valid & unoccupied, but walled off by static furniture/void -> snap home cleanly.
      state.path = [];
      return { waypoints: [], snap: true, reachedSafeStop: true };
    };

    for (const seat of seats) {
      let state = this.states.get(seat.seatId);
      if (!state) {
        state = {
          phase: "at_home",
          timerS: nextIdleWaitS(seat.seatId, 0),
          step: 0,
          spot: null,
          lastObjectId: null,
          visitsThisTrip: 0,
          path: [],
        };
        this.states.set(seat.seatId, state);
      }
      if (state.replanCooldownS && state.replanCooldownS > 0) {
        state.replanCooldownS = Math.max(0, state.replanCooldownS - dt);
      }

      const currentTile = tileOfPoint(seat.pos);
      const currentKey = cellKey(currentTile.gx, currentTile.gz);
      const homeTile = tileOfPoint(seat.homePoint);
      const homeKey = cellKey(homeTile.gx, homeTile.gz);
      const { blocked: seatBlocked, hardBlocked } = buildSeatSets(
        world.blocked,
        seat.seatId,
        seatCurrentTiles,
        reservedSpotBySeat,
        claimedTransitBySeat,
        floorHomeBySeat,
      );

      const errandQueue = this.errands.get(seat.seatId);
      const hasQueuedErrand = errandQueue !== undefined && errandQueue.length > 0;
      const homeRequested = hasQueuedErrand && errandQueue.some((item) => item.target.kind === "home");
      const busyWithCurrentErrand =
        !homeRequested &&
        state.errand === true &&
        state.phase === "visiting" &&
        (!state.errandArrived || state.timerS - dt > Math.max(0, (state.errandDwellS ?? ERRAND_PAUSE_S) - ERRAND_CHAIN_DWELL_S));
      const nextErrand = !busyWithCurrentErrand && hasQueuedErrand ? errandQueue[0] : undefined;
      if (nextErrand && isSeatIdleEligible(seat, globalSuspended, true)) {
        if (homeRequested) {
          this.errands.delete(seat.seatId);
        } else {
          errandQueue!.shift();
          if (errandQueue!.length === 0) this.errands.delete(seat.seatId);
        }
        const activeTarget = homeRequested ? ({ kind: "home" } as const) : nextErrand.target;
        if (activeTarget.kind === "home") {
          if (state.phase === "visiting") {
            reservedSpotBySeat.delete(seat.seatId);
            state.phase = "returning";
            state.spot = null;
            state.path = [];
            state.visitsThisTrip = 0;
            state.step += 1;
          }
          state.errand = state.phase === "returning";
          state.errandArrived = false;
        } else if (activeTarget.kind === "seat") {
          const peerPos = seatPosById.get(activeTarget.targetSeatId);
          const avoid = activeTarget.avoidCells;
          let picked = peerPos
            ? this.pickSeatErrandSpot(
                activeTarget.targetSeatId,
                peerPos,
                currentTile,
                world,
                seatBlocked,
                avoid,
              )
            : null;
          if (!picked && activeTarget.fallbackObjectId) {
            const wanted = new Set<ObjectId>([activeTarget.fallbackObjectId]);
            picked = this.pickReachableSpot(
              seat.seatId,
              state.step,
              null,
              currentTile,
              world,
              seatBlocked,
              (spot) => wanted.has(spot.objectId) && !avoid?.has(cellKey(spot.tile.gx, spot.tile.gz)),
            );
          }
          if (picked) {
            reservedSpotBySeat.set(seat.seatId, cellKey(picked.spot.tile.gx, picked.spot.tile.gz));
            state.phase = "visiting";
            state.spot = picked.spot;
            state.path = picked.path;
            state.lastObjectId = picked.spot.objectId;
            state.visitsThisTrip = 2;
            state.timerS = activeTarget.dwellS ?? ERRAND_PAUSE_S;
            state.errandDwellS = state.timerS;
            state.step += 1;
            state.errand = true;
            state.errandArrived = false;
          }
        } else {
          const wanted = new Set<ObjectId>(activeTarget.objectIds);
          const avoid = activeTarget.avoidCells;
          const picked = this.pickReachableSpot(
            seat.seatId,
            state.step,
            null,
            currentTile,
            world,
            seatBlocked,
            (spot) => wanted.has(spot.objectId) && !avoid?.has(cellKey(spot.tile.gx, spot.tile.gz)),
          );
          if (picked) {
            reservedSpotBySeat.set(seat.seatId, cellKey(picked.spot.tile.gx, picked.spot.tile.gz));
            state.phase = "visiting";
            state.spot = picked.spot;
            state.path = picked.path;
            state.lastObjectId = picked.spot.objectId;
            state.visitsThisTrip = 2;
            state.timerS = activeTarget.dwellS ?? ERRAND_PAUSE_S;
            state.errandDwellS = state.timerS;
            state.step += 1;
            state.errand = true;
            state.errandArrived = false;
          }
        }
      }

      if (!seat.hasManualFloorOverride) state.dropLinger = false;
      // A fresh floor drop beside a lounge prop: walk the short step over and lounge there.
      if (this.dropVisitRequests.delete(seat.seatId) && seat.hasManualFloorOverride && isSeatDropLoungeEligible(seat, globalSuspended)) {
        const picked = this.pickDropLoungeSpot(seat.seatId, state.step, false, null, seat.homePoint, currentTile, world, seatBlocked);
        if (picked) {
          reservedSpotBySeat.set(seat.seatId, cellKey(picked.spot.tile.gx, picked.spot.tile.gz));
          state.phase = "visiting";
          state.spot = picked.spot;
          state.path = picked.path;
          state.replanCooldownS = 0;
          state.lastObjectId = picked.spot.objectId;
          state.visitsThisTrip = 1;
          state.timerS = DROP_LOUNGE_DWELL_S;
          state.step += 1;
          state.errand = false;
          state.errandArrived = false;
          state.dropLinger = true;
        }
      }

      const activeErrand = state.errand === true && state.phase !== "at_home" && state.phase !== "preempted_returning";
      if (!isSeatMotionEligible(seat, globalSuspended, activeErrand)) {
        const wasStrolling = state.phase === "visiting" || state.phase === "returning";
        const wasPreemptedReturning = state.phase === "preempted_returning";

        // Dragging, or a floor-parked seat standing at her drop point, stays exactly where the user put her.
        // (A floor-parked seat out on a drop visit falls through: she walks back to the drop point, never the desk.)
        if (seat.isDragging || (seat.hasManualFloorOverride && !wasStrolling && !wasPreemptedReturning)) {
          if (state.phase !== "at_home") {
            state.phase = "at_home";
            state.spot = null;
            state.path = [];
            state.visitsThisTrip = 0;
            state.step += 1;
            state.timerS = nextIdleWaitS(seat.seatId, state.step);
            reservedSpotBySeat.delete(seat.seatId);
          }
          directives.set(seat.seatId, { kind: "none" });
          continue;
        }

        if (!wasStrolling && !wasPreemptedReturning) {
          directives.set(seat.seatId, { kind: "none" });
          continue;
        }

        // Build Mode or reduceMotion: cancel cleanly and snap home ONLY if home is walkable, unoccupied,
        // and unblocked (exempting furniture ONLY for the seat's own chair)!
        const allowHomeFurniture = seat.hasStationChair === true;
        const homeSafe =
          world.walkable.has(homeKey) &&
          !hardBlocked.has(homeKey) &&
          (allowHomeFurniture || !world.blocked.has(homeKey));

        if (reduceMotion) {
          state.phase = "at_home";
          state.spot = null;
          state.path = [];
          state.visitsThisTrip = 0;
          state.step += 1;
          state.timerS = nextIdleWaitS(seat.seatId, state.step);
          reservedSpotBySeat.delete(seat.seatId);
          if (homeSafe) {
            claimedTransitBySeat.set(seat.seatId, homeKey);
            directives.set(seat.seatId, { kind: "preempt_home", waypoints: [], snap: true });
          } else {
            const safeFallback = findNearestSafeReturnPath(
              currentTile,
              homeTile,
              world.walkable,
              seatBlocked,
              hardBlocked,
            );
            const fallbackPoint =
              safeFallback?.targetPoint ??
              findNearestSafeWalkableCell(currentTile, world.walkable, seatBlocked, hardBlocked) ??
              { ...seat.pos };
            const fallbackTile = tileOfPoint(fallbackPoint);
            claimedTransitBySeat.set(seat.seatId, cellKey(fallbackTile.gx, fallbackTile.gz));
            directives.set(seat.seatId, { kind: "preempt_home", waypoints: [fallbackPoint], snap: true });
          }
          continue;
        }

        if (pausedForBuild) {
          // Normal motion in Build Mode: NEVER snap across obstacles!
          // Route via BFS to home if reachable, else via BFS to a distinct reachable safe fallback,
          // else hold cleanly in place and keep revalidating every tick until a path opens.
          if (wasStrolling) {
            state.phase = "preempted_returning";
            state.spot = null;
            state.path = [];
            state.visitsThisTrip = 0;
            state.step += 1;
            state.timerS = nextIdleWaitS(seat.seatId, state.step);
            reservedSpotBySeat.delete(seat.seatId);
          }

          const homeDist = Math.hypot(seat.pos.gx - seat.homePoint.gx, seat.pos.gz - seat.homePoint.gz);
          if (homeDist <= ARRIVAL_EPSILON_TILES && homeSafe) {
            state.phase = "at_home";
            state.path = [];
            reservedSpotBySeat.delete(seat.seatId);
            claimedTransitBySeat.set(seat.seatId, homeKey);
            directives.set(seat.seatId, {
              kind: "preempt_home",
              waypoints: [seat.homePoint],
              snap: false,
            });
            continue;
          }

          if (homeSafe) {
            let homeRoute = trimAndValidatePath(
              state.path,
              seat.pos,
              homeTile,
              world.walkable,
              seatBlocked,
              hardBlocked,
              allowHomeFurniture,
            );
            if (!homeRoute) {
              homeRoute = findIdleGridPath(currentTile, homeTile, world.walkable, seatBlocked, {
                allowStartBlocked: true,
                allowGoalBlocked: allowHomeFurniture,
                hardBlocked,
              });
            }
            if (homeRoute) {
              state.phase = "preempted_returning";
              state.path = homeRoute;
              reservedSpotBySeat.set(seat.seatId, homeKey);
              claimNextCellForPath(seat.seatId, homeRoute, currentKey);
              directives.set(seat.seatId, {
                kind: "preempt_home",
                waypoints: idlePathToWaypoints(homeRoute, seat.homePoint),
                snap: false,
              });
              continue;
            }
          }

          let fallbackRoute: { path: GridCoord[]; targetPoint: GridPoint } | null = null;
          let hadCachedFallback = false;
          if (state.path.length > 0) {
            const cachedDest = state.path[state.path.length - 1]!;
            const validCached = trimAndValidatePath(
              state.path,
              seat.pos,
              cachedDest,
              world.walkable,
              seatBlocked,
              hardBlocked,
              false,
            );
            if (validCached) {
              fallbackRoute = { path: validCached, targetPoint: tileCenterPoint(cachedDest) };
              hadCachedFallback = true;
            }
          }
          if (!fallbackRoute) {
            fallbackRoute = findNearestSafeReturnPath(
              currentTile,
              homeTile,
              world.walkable,
              seatBlocked,
              hardBlocked,
            );
          }

          if (fallbackRoute && fallbackRoute.path.length > 1) {
            const destCoord = fallbackRoute.path[fallbackRoute.path.length - 1]!;
            const destKey = cellKey(destCoord.gx, destCoord.gz);
            state.phase = "preempted_returning";
            state.path = fallbackRoute.path;
            reservedSpotBySeat.set(seat.seatId, destKey);
            claimNextCellForPath(seat.seatId, fallbackRoute.path, currentKey);
            directives.set(seat.seatId, {
              kind: "preempt_home",
              waypoints: idlePathToWaypoints(fallbackRoute.path, fallbackRoute.targetPoint),
              snap: false,
            });
            continue;
          }

          if (fallbackRoute && !homeSafe && hadCachedFallback) {
            const destCoord = fallbackRoute.path[fallbackRoute.path.length - 1]!;
            const destKey = cellKey(destCoord.gx, destCoord.gz);
            const distToFallback = Math.hypot(
              seat.pos.gx - fallbackRoute.targetPoint.gx,
              seat.pos.gz - fallbackRoute.targetPoint.gz,
            );
            if (distToFallback <= ARRIVAL_EPSILON_TILES) {
              state.phase = "at_home";
              state.path = [];
              reservedSpotBySeat.delete(seat.seatId);
              claimedTransitBySeat.set(seat.seatId, destKey);
              directives.set(seat.seatId, {
                kind: "preempt_home",
                waypoints: [fallbackRoute.targetPoint],
                snap: false,
              });
              continue;
            }
          }

          // Isolated on current tile or walled off from home/any multi-tile fallback:
          // Hold cleanly in place (`snap: false`) and stay in `preempted_returning` to revalidate every tick.
          state.phase = "preempted_returning";
          state.path = [];
          reservedSpotBySeat.delete(seat.seatId);
          claimedTransitBySeat.set(seat.seatId, currentKey);
          directives.set(seat.seatId, {
            kind: "preempt_home",
            waypoints: [{ ...seat.pos }],
            snap: false,
          });
          continue;
        }

        // Work turn / approval / autonomy change: keep under LIVE per-tick route & occupancy validation!
        if (wasStrolling) {
          state.phase = "preempted_returning";
          state.spot = null;
          state.path = [];
          state.visitsThisTrip = 0;
          state.step += 1;
          state.timerS = nextIdleWaitS(seat.seatId, state.step);
          reservedSpotBySeat.delete(seat.seatId);
        }

        const homeDist = Math.hypot(seat.pos.gx - seat.homePoint.gx, seat.pos.gz - seat.homePoint.gz);
        if (homeDist <= ARRIVAL_EPSILON_TILES && homeSafe) {
          state.phase = "at_home";
          state.path = [];
          // On the transition tick from an active stroll, emit `preempt_home` (snap) so CharacterLayer clears
          // any queued outbound stroll waypoints and restores seated placement immediately. A return that was
          // already preempted (e.g. by `sync()`) settles the last step home, restoring her station placement.
          directives.set(
            seat.seatId,
            wasStrolling
              ? { kind: "preempt_home", waypoints: [], snap: true }
              : wasPreemptedReturning
                ? { kind: "preempt_home", waypoints: [{ ...seat.homePoint }], snap: false }
                : { kind: "none" },
          );
          continue;
        }

        const resolved = resolveReturnRoute(seat, state, currentTile, homeTile, seatBlocked, hardBlocked);
        if (resolved.snap) {
          state.phase = "at_home";
          state.path = [];
        }
        directives.set(seat.seatId, {
          kind: "preempt_home",
          waypoints: resolved.waypoints,
          snap: resolved.snap,
        });
        continue;
      }

      // Seat became idle-eligible again while still on a preempted return -> finish returning casually.
      if (state.phase === "preempted_returning") {
        state.phase = "returning";
      }
      const speedMultiplier = state.errand ? 1 : IDLE_STROLL_SPEED_MULTIPLIER;

      if (state.phase === "at_home") {
        state.errand = false;
        if (seat.onOuting) {
          // The daemon's outing owns this seat: hold the idle timer instead of strolling off.
          state.timerS = Math.max(state.timerS, IDLE_MIN_PAUSE_S);
          directives.set(seat.seatId, { kind: "none" });
          continue;
        }
        // Parked on the floor: only a Living seat dropped beside a lounge keeps drifting, and only around her drop point.
        if (seat.hasManualFloorOverride && !(state.dropLinger === true && seat.autonomyMode === "living")) {
          directives.set(seat.seatId, { kind: "none" });
          continue;
        }
        state.timerS -= dt;
        if (state.timerS > 0) {
          directives.set(seat.seatId, { kind: "none" });
          continue;
        }
        const picked = seat.hasManualFloorOverride
          ? this.pickDropLoungeSpot(seat.seatId, state.step, true, state.lastObjectId, seat.homePoint, currentTile, world, seatBlocked)
          : this.pickReachableSpot(seat.seatId, state.step, state.lastObjectId, currentTile, world, seatBlocked);
        state.step += 1;
        if (!picked) {
          state.timerS = nextIdleWaitS(seat.seatId, state.step);
          directives.set(seat.seatId, { kind: "none" });
          continue;
        }
        const tileKey = cellKey(picked.spot.tile.gx, picked.spot.tile.gz);
        reservedSpotBySeat.set(seat.seatId, tileKey);
        claimNextCellForPath(seat.seatId, picked.path, currentKey);
        state.phase = "visiting";
        state.spot = picked.spot;
        state.path = picked.path;
        state.replanCooldownS = 0;
        state.lastObjectId = picked.spot.objectId;
        state.visitsThisTrip = 1;
        state.timerS = nextIdlePauseS(seat.seatId, state.step);
        directives.set(seat.seatId, {
          kind: "stroll",
          point: picked.spot.point,
          waypoints: idlePathToWaypoints(picked.path, picked.spot.point),
          faceDir: picked.spot.faceDir,
          objectId: picked.spot.objectId,
          tileKey,
          speedMultiplier: IDLE_STROLL_SPEED_MULTIPLIER,
        });
        continue;
      }

      if (state.phase === "visiting") {
        const spot = state.spot;
        const tileKey = spot ? cellKey(spot.tile.gx, spot.tile.gz) : "";
        const isDynamicSeatSpot = spot !== null && spot.objectId.startsWith(DYNAMIC_SEAT_SPOT_PREFIX);
        const spotStillValid =
          spot !== null &&
          world.walkable.has(tileKey) &&
          !seatBlocked.has(tileKey) &&
          (isDynamicSeatSpot || spotLookup.has(`${spot.objectId}@${tileKey}`));

        // Revalidate active path against live occupancy & transit claims; replan via BFS if blocked.
        // A drop visit stays a short step: a (re)plan that would walk farther gives the visit up.
        const tooFarForDropVisit = (path: readonly GridCoord[]): boolean =>
          seat.hasManualFloorOverride && path.length - 1 > DROP_LOUNGE_RADIUS_TILES;
        let activePath = spotStillValid
          ? trimAndValidatePath(state.path, seat.pos, spot.tile, world.walkable, seatBlocked, hardBlocked, false)
          : null;
        if (spot && spotStillValid && !activePath) {
          if ((state.replanCooldownS ?? 0) > 0) {
            claimedTransitBySeat.set(seat.seatId, currentKey);
            directives.set(seat.seatId, {
              kind: "stroll",
              point: spot.point,
              waypoints: [{ ...seat.pos }],
              faceDir: spot.faceDir,
              objectId: spot.objectId,
              tileKey,
              speedMultiplier,
            });
            continue;
          }
          activePath = findIdleGridPath(currentTile, spot.tile, world.walkable, seatBlocked, {
            allowStartBlocked: true,
            allowGoalBlocked: false,
            hardBlocked,
          });
          if (activePath && tooFarForDropVisit(activePath)) activePath = null;
        }

        // If the spot is still statically reachable, only blocked transiently by another seat's transit
        // claim this tick (e.g. a narrow plus-corridor bottleneck), HOLD in current cell for a brief cooldown!
        if (spot && spotStillValid && !activePath) {
          const staticBlocked = new Set<string>(world.blocked);
          const staticHardBlocked = new Set<string>();
          for (const [otherId, tKey] of seatCurrentTiles) {
            if (otherId !== seat.seatId) {
              staticBlocked.add(tKey);
              staticHardBlocked.add(tKey);
            }
          }
          for (const reserved of [reservedSpotBySeat, floorHomeBySeat]) {
            for (const [otherId, sKey] of reserved) {
              if (otherId !== seat.seatId) {
                staticBlocked.add(sKey);
                staticHardBlocked.add(sKey);
              }
            }
          }
          const staticPath = findIdleGridPath(currentTile, spot.tile, world.walkable, staticBlocked, {
            allowStartBlocked: true,
            allowGoalBlocked: false,
            hardBlocked: staticHardBlocked,
          });
          if (staticPath && !tooFarForDropVisit(staticPath)) {
            state.replanCooldownS = IDLE_REPLAN_COOLDOWN_S;
            claimedTransitBySeat.set(seat.seatId, currentKey);
            directives.set(seat.seatId, {
              kind: "stroll",
              point: spot.point,
              waypoints: [{ ...seat.pos }],
              faceDir: spot.faceDir,
              objectId: spot.objectId,
              tileKey,
              speedMultiplier,
            });
            continue;
          }
        }

        if (!spot || !spotStillValid || !activePath) {
          reservedSpotBySeat.delete(seat.seatId);
          state.phase = "returning";
          state.spot = null;
          state.replanCooldownS = 0;
          state.visitsThisTrip = 0;
          state.step += 1;
          const resolved = resolveReturnRoute(seat, state, currentTile, homeTile, seatBlocked, hardBlocked);
          if (resolved.snap) {
            state.phase = "at_home";
            state.path = [];
          }
          directives.set(seat.seatId, {
            kind: "return_home",
            waypoints: resolved.waypoints,
            snap: resolved.snap,
            speedMultiplier,
          });
          continue;
        }

        state.replanCooldownS = 0;
        state.path = activePath;
        claimNextCellForPath(seat.seatId, activePath, currentKey);
        const dist = Math.hypot(seat.pos.gx - spot.point.gx, seat.pos.gz - spot.point.gz);
        if (dist <= ARRIVAL_EPSILON_TILES) {
          if (state.errand && !state.errandArrived) {
            state.errandArrived = true;
            this.arrivedErrands.add(seat.seatId);
          }
          state.timerS -= dt;
        }
        if (state.timerS > 0) {
          directives.set(seat.seatId, {
            kind: "stroll",
            point: spot.point,
            waypoints: idlePathToWaypoints(activePath, spot.point),
            faceDir: spot.faceDir,
            objectId: spot.objectId,
            tileKey,
            speedMultiplier,
          });
          continue;
        }

        // Cozy pause finished: calm single-stop stroll returns home directly.
        reservedSpotBySeat.delete(seat.seatId);
        state.step += 1;
        state.phase = "returning";
        state.spot = null;
        state.replanCooldownS = 0;
        state.visitsThisTrip = 0;
        const resolved = resolveReturnRoute(seat, state, currentTile, homeTile, seatBlocked, hardBlocked);
        if (resolved.snap) {
          state.phase = "at_home";
          state.path = [];
        }
        directives.set(seat.seatId, {
          kind: "return_home",
          waypoints: resolved.waypoints,
          snap: resolved.snap,
          speedMultiplier,
        });
        continue;
      }

      // phase === "returning"
      const allowReturnHomeFurniture = seat.hasStationChair === true;
      const returnHomeSafe =
        world.walkable.has(homeKey) &&
        !hardBlocked.has(homeKey) &&
        (allowReturnHomeFurniture || !world.blocked.has(homeKey));
      const homeDist = Math.hypot(seat.pos.gx - seat.homePoint.gx, seat.pos.gz - seat.homePoint.gz);
      if (homeDist <= ARRIVAL_EPSILON_TILES && returnHomeSafe) {
        state.phase = "at_home";
        state.spot = null;
        state.path = [];
        state.visitsThisTrip = 0;
        state.errand = false;
        state.errandArrived = false;
        state.step += 1;
        state.timerS = nextIdleWaitS(seat.seatId, state.step);
        directives.set(seat.seatId, { kind: "none" });
        continue;
      }

      const resolved = resolveReturnRoute(seat, state, currentTile, homeTile, seatBlocked, hardBlocked);
      if (resolved.snap) {
        state.phase = "at_home";
        state.spot = null;
        state.path = [];
        state.visitsThisTrip = 0;
        state.errand = false;
        state.errandArrived = false;
        state.step += 1;
        state.timerS = nextIdleWaitS(seat.seatId, state.step);
      }
      directives.set(seat.seatId, {
        kind: "return_home",
        waypoints: resolved.waypoints,
        snap: resolved.snap,
        speedMultiplier,
      });
    }

    return directives;
  }

  /** Build ONE BFS reachability tree from `startTile`, filter spots in O(1), and reconstruct only the winner! */
  private pickReachableSpot(
    seatId: SeatId,
    step: number,
    lastObjectId: ObjectId | null,
    startTile: GridCoord,
    world: IdleWorldContext,
    seatBlocked: ReadonlySet<string>,
    /** Errand destinations: pick among these spots (errand spots included) instead of the stroll list. */
    errandFilter?: (spot: IdleDecorSpot) => boolean,
  ): { spot: IdleDecorSpot; path: GridCoord[] } | null {
    const startKey = cellKey(startTile.gx, startTile.gz);
    const candidates = errandFilter ? [...world.spots, ...(world.errandSpots ?? [])].filter(errandFilter) : world.spots;
    if (candidates.length === 0) return null;

    // Every reachable prop is in the draw: distance weighting (not a hard radius) keeps strolls local.
    const reach = computeIdleReachabilityMap(startTile, world.walkable, seatBlocked, true);
    const reachableSpots: IdleDecorSpot[] = [];
    for (const spot of candidates) {
      const key = cellKey(spot.tile.gx, spot.tile.gz);
      if (key === startKey) continue;
      if (!reach.parent.has(key)) continue;
      reachableSpots.push(spot);
    }
    if (reachableSpots.length === 0) return null;

    const near = (spot: IdleDecorSpot): number => Math.abs(spot.tile.gx - startTile.gx) + Math.abs(spot.tile.gz - startTile.gz);
    const chosen = errandFilter
      ? reachableSpots.reduce((best, spot) => (near(spot) < near(best) ? spot : best))
      : pickWeightedStrollSpot(seatId, step, lastObjectId, startTile, reachableSpots);
    if (!chosen) return null;

    const path = reconstructReachabilityPath(reach, cellKey(chosen.tile.gx, chosen.tile.gz));
    if (!path) return null;
    return { spot: chosen, path };
  }

  /**
   * A lounge spot within `DROP_LOUNGE_RADIUS_TILES` of `anchor` (the drop point), at most that many
   * BFS steps from `startTile`, and not held by another seat (`seatBlocked` carries their tiles,
   * reservations and transit claims). The drop itself takes the spot nearest the anchor (her own tile
   * counts); later `lingering` visits pick by distance weight and never her own tile.
   */
  private pickDropLoungeSpot(
    seatId: SeatId,
    step: number,
    lingering: boolean,
    lastObjectId: ObjectId | null,
    anchor: GridPoint,
    startTile: GridCoord,
    world: IdleWorldContext,
    seatBlocked: ReadonlySet<string>,
  ): { spot: IdleDecorSpot; path: GridCoord[] } | null {
    const nearby = world.spots.filter(
      (spot) => Math.hypot(spot.point.gx - anchor.gx, spot.point.gz - anchor.gz) <= DROP_LOUNGE_RADIUS_TILES,
    );
    if (nearby.length === 0) return null;
    const startKey = cellKey(startTile.gx, startTile.gz);
    const reach = computeIdleReachabilityMap(startTile, world.walkable, seatBlocked, true, DROP_LOUNGE_RADIUS_TILES);
    const candidates: Array<{ spot: IdleDecorSpot; path: GridCoord[] }> = [];
    for (const spot of nearby) {
      const key = cellKey(spot.tile.gx, spot.tile.gz);
      if (key === startKey) {
        // Dropped right on a spot: lounge there, unless another seat already reserved or claimed it.
        if (!lingering && !seatBlocked.has(key)) candidates.push({ spot, path: [{ ...startTile }] });
        continue;
      }
      const path = reconstructReachabilityPath(reach, key);
      if (!path || path.length - 1 > DROP_LOUNGE_RADIUS_TILES) continue;
      candidates.push({ spot, path });
    }
    if (candidates.length === 0) return null;
    if (lingering) {
      const anchorTile = tileOfPoint(anchor);
      const chosen = pickWeightedStrollSpot(seatId, step, lastObjectId, anchorTile, candidates.map((c) => c.spot));
      return candidates.find((c) => c.spot === chosen) ?? null;
    }
    const anchorDist = (c: { spot: IdleDecorSpot; path: GridCoord[] }): number =>
      Math.hypot(c.spot.point.gx - anchor.gx, c.spot.point.gz - anchor.gz);
    return candidates.reduce((best, c) => {
      const d = anchorDist(c) - anchorDist(best);
      return d < -1e-9 || (Math.abs(d) <= 1e-9 && c.path.length < best.path.length) ? c : best;
    });
  }

  /** Walk up to a reachable tile next to another seat's live position, facing directly toward them. */
  private pickSeatErrandSpot(
    targetSeatId: SeatId,
    peerPos: GridPoint,
    startTile: GridCoord,
    world: IdleWorldContext,
    seatBlocked: ReadonlySet<string>,
    avoidCells?: ReadonlySet<string>,
  ): { spot: IdleDecorSpot; path: GridCoord[] } | null {
    const startKey = cellKey(startTile.gx, startTile.gz);
    const peerTile = tileOfPoint(peerPos);
    const reach = computeIdleReachabilityMap(startTile, world.walkable, seatBlocked, true);

    const pickFromOffsets = (
      offsets: ReadonlyArray<readonly [number, number]>,
      respectAvoid: boolean,
    ): { tile: GridCoord; path: GridCoord[] } | null => {
      let best: { tile: GridCoord; path: GridCoord[]; score: number } | null = null;
      for (const [dx, dz] of offsets) {
        const tile: GridCoord = { gx: peerTile.gx + dx, gz: peerTile.gz + dz };
        const key = cellKey(tile.gx, tile.gz);
        if (respectAvoid && avoidCells?.has(key)) continue;
        if (key !== startKey && !reach.parent.has(key)) continue;
        if (!world.walkable.has(key) || (key !== startKey && seatBlocked.has(key))) continue;
        const path = key === startKey ? [startTile] : reconstructReachabilityPath(reach, key);
        if (!path) continue;
        const score = path.length * 10 + Math.abs(dx) + Math.abs(dz);
        if (!best || score < best.score) best = { tile, path, score };
      }
      return best ? { tile: best.tile, path: best.path } : null;
    };

    const ring1: ReadonlyArray<readonly [number, number]> = [
      [0, 1],
      [1, 0],
      [0, -1],
      [-1, 0],
      [1, 1],
      [1, -1],
      [-1, 1],
      [-1, -1],
    ];
    const ring2: ReadonlyArray<readonly [number, number]> = [
      [0, 2],
      [2, 0],
      [0, -2],
      [-2, 0],
      [1, 2],
      [2, 1],
      [-1, 2],
      [2, -1],
      [1, -2],
      [-2, 1],
      [-1, -2],
      [-2, -1],
    ];

    const chosen =
      pickFromOffsets(ring1, true) ??
      pickFromOffsets(ring2, true) ??
      pickFromOffsets(ring1, false) ??
      pickFromOffsets(ring2, false);
    if (!chosen) return null;

    const point = tileCenterPoint(chosen.tile);
    const dx = peerPos.gx - point.gx;
    const dz = peerPos.gz - point.gz;
    const len = Math.hypot(dx, dz) || 1;
    const spot: IdleDecorSpot = {
      objectId: `${DYNAMIC_SEAT_SPOT_PREFIX}${targetSeatId}`,
      assetId: "peer_visit",
      tile: chosen.tile,
      point,
      faceDir: { gx: dx / len, gz: dz / len },
    };
    return { spot, path: chosen.path };
  }
}
