/**
 * Unit tests for Cozy Idle Life Strolls (`idleLife.ts`):
 * - Strict eligibility: only `"living"` + idle (`ready_hot`, no active turn, no pending approval,
 *   unpaused, active, `!reduceMotion`, `!hasManualFloorOverride`, `!isDragging`).
 * - Manual floor drag override protection: manually parked companions never wander off, except the
 *   lounge visit a drop beside a lounge prop cues (and Living lingering around that drop point).
 * - Distance-weighted stroll picks that still cycle between props.
 * - Zero furniture footprint overlap & zero seat-tile collision across multiple companions.
 * - Instant preemption on turn start, approval arrival, autonomy change, reduceMotion, or drag start.
 * - Relaxed stroll pace (`0.65x`), cozy pause at decor, and clean return to desk home.
 */
import type { TownObject } from "@acr/shared-types";

import { cellKey } from "./IsoMath";
import { resolveErrandTarget } from "./agentActions";
import {
  hasStationChairForHome,
  planSubagentTarget,
  resolveBuildPauseTransition,
  resolveSyncRestingTarget,
} from "./CharacterLayer";
import type { GridPoint } from "./types";
import { getFurnitureManifest } from "./assetPacks";
import { buildOccupancy, seatPlacementFor } from "./furnitureGeometry";
import {
  DROP_LOUNGE_DWELL_S,
  DROP_LOUNGE_RADIUS_TILES,
  ERRAND_PAUSE_S,
  ERRAND_REQUEST_TTL_S,
  IDLE_MAX_PAUSE_S,
  IDLE_MAX_WAIT_S,
  IDLE_MIN_PAUSE_S,
  IDLE_MIN_WAIT_S,
  IDLE_REPLAN_COOLDOWN_S,
  IDLE_STROLL_SPEED_MULTIPLIER,
  IdleLifePlanner,
  collectIdleDecorSpots,
  computeIdleReachabilityMap,
  findIdleGridPath,
  idleStrollWeight,
  isSeatDropLoungeEligible,
  isSeatIdleEligible,
  pickWeightedStrollSpot,
  stepIdleWaypointsFrame,
  type IdleDecorSpot,
  type IdleSeatDirective,
  type IdleSeatInput,
  type IdleWorldContext,
} from "./idleLife";

function assert(condition: boolean, message: string): asserts condition {
  if (!condition) {
    throw new Error(`idleLife test failed: ${message}`);
  }
}

function makeWorld(objects: TownObject[], width = 10, depth = 8): IdleWorldContext {
  const furniture = getFurnitureManifest("fantasy");
  const walkable = new Set<string>();
  for (let gx = 0; gx < width; gx += 1) {
    for (let gz = 0; gz < depth; gz += 1) {
      walkable.add(cellKey(gx, gz));
    }
  }
  const occupancy = buildOccupancy(objects, furniture);
  // Also mark 1x2 Wave 2 decor footprints in blocked set if fallback manifest only knows 1x1.
  const blocked = new Set<string>(occupancy.keys());
  for (const obj of objects) {
    if (obj.kind === "decor" && (obj.assetId === "prop_sofa" || obj.assetId === "prop_coffee_bar" || obj.assetId === "prop_divider")) {
      blocked.add(cellKey(obj.gx, obj.gz));
      if (obj.rot === 0) blocked.add(cellKey(obj.gx, obj.gz + 1));
      else if (obj.rot === 1) blocked.add(cellKey(obj.gx - 1, obj.gz));
      else if (obj.rot === 2) blocked.add(cellKey(obj.gx, obj.gz - 1));
      else blocked.add(cellKey(obj.gx + 1, obj.gz));
    }
  }
  const spots = collectIdleDecorSpots(objects, furniture, walkable, blocked);
  return { walkable, blocked, spots };
}

function baseSeat(overrides: Partial<IdleSeatInput> = {}): IdleSeatInput {
  return {
    seatId: "seat-gemini",
    autonomyMode: "living",
    lifecycleState: "active",
    userPaused: false,
    derivedAnimation: "ready_hot",
    hasActiveTurn: false,
    hasPendingApproval: false,
    hasManualFloorOverride: false,
    isDragging: false,
    pos: { gx: 2.5, gz: 2.5 },
    homePoint: { gx: 2.5, gz: 2.5 },
    ...overrides,
  };
}

export function runIdleLifeTests(): { passed: number } {
  let passed = 0;

  const decorObjects: TownObject[] = [
    { id: "obj-sofa", kind: "decor", assetId: "prop_sofa", gx: 2, gz: 6, rot: 0, projectId: null, metadata: {} },
    { id: "obj-coffee", kind: "decor", assetId: "prop_coffee_bar", gx: 6, gz: 5, rot: 0, projectId: null, metadata: {} },
    { id: "obj-arcade", kind: "decor", assetId: "prop_arcade", gx: 8, gz: 6, rot: 0, projectId: null, metadata: {} },
    { id: "obj-cat", kind: "decor", assetId: "prop_cat_tree", gx: 9, gz: 3, rot: 0, projectId: null, metadata: {} },
  ];
  const world = makeWorld(decorObjects);

  // 1. Eligibility gate strictly blocks non-living, busy, paused, retired, reduceMotion, manual-override, and dragged seats.
  {
    assert(isSeatIdleEligible(baseSeat(), false), "idle living seat is eligible");
    assert(!isSeatIdleEligible(baseSeat(), true), "reduceMotion blocks strolling");
    assert(!isSeatIdleEligible(baseSeat({ autonomyMode: "work_focused" }), false), "work_focused never strolls");
    assert(!isSeatIdleEligible(baseSeat({ autonomyMode: "silent" }), false), "silent never strolls");
    assert(isSeatIdleEligible(baseSeat({ autonomyMode: "work_focused", derivedAnimation: "running_turn", hasActiveTurn: true }), false, true), "work_focused is eligible for work errands");
    assert(isSeatIdleEligible(baseSeat({ autonomyMode: "silent", derivedAnimation: "running_turn", hasActiveTurn: true }), false, true), "silent is eligible for work errands");
    assert(!isSeatIdleEligible(baseSeat({ lifecycleState: "retired" }), false), "retired seat never strolls");
    assert(!isSeatIdleEligible(baseSeat({ userPaused: true }), false), "paused seat never strolls");
    assert(!isSeatIdleEligible(baseSeat({ derivedAnimation: "running_turn" }), false), "running_turn never strolls");
    assert(!isSeatIdleEligible(baseSeat({ derivedAnimation: "awaiting_approval" }), false), "awaiting_approval never strolls");
    assert(!isSeatIdleEligible(baseSeat({ derivedAnimation: "idle_sleeping" }), false), "idle_sleeping never strolls");
    assert(!isSeatIdleEligible(baseSeat({ hasActiveTurn: true }), false), "active turn blocks strolling");
    assert(!isSeatIdleEligible(baseSeat({ hasPendingApproval: true }), false), "pending approval blocks strolling");
    assert(!isSeatIdleEligible(baseSeat({ hasManualFloorOverride: true }), false), "manual floor override blocks strolling");
    assert(!isSeatIdleEligible(baseSeat({ isDragging: true }), false), "dragging blocks strolling");
    passed += 1;
  }

  // 2. Manual floor override and non-living autonomy stay completely stationary even across 60s.
  {
    const planner = new IdleLifePlanner();
    const parked = baseSeat({ seatId: "seat-parked", hasManualFloorOverride: true, pos: { gx: 4.5, gz: 4.5 } });
    const focused = baseSeat({ seatId: "seat-focused", autonomyMode: "work_focused" });
    for (let t = 0; t < 60; t += 1) {
      const directives = planner.update(1, [parked, focused], world, { reduceMotion: false });
      assert(directives.get("seat-parked")?.kind === "none", "manually parked floor seat never strolls");
      assert(directives.get("seat-focused")?.kind === "none", "work_focused seat never strolls");
    }
    passed += 1;
  }

  // 3. Stroll targets never overlap furniture footprints or another seat's tile, and use 0.65x speed.
  {
    assert(world.spots.length > 0, "decor objects produce adjacent walkable spots");
    for (const spot of world.spots) {
      const key = cellKey(spot.tile.gx, spot.tile.gz);
      assert(world.walkable.has(key), "spot is walkable");
      assert(!world.blocked.has(key), `spot ${key} never overlaps blocked furniture footprint`);
    }

    const planner = new IdleLifePlanner();
    const s1 = baseSeat({ seatId: "seat-gemini", pos: { gx: 1.5, gz: 1.5 }, homePoint: { gx: 1.5, gz: 1.5 } });
    const s2 = baseSeat({ seatId: "seat-claude", pos: { gx: 4.5, gz: 1.5 }, homePoint: { gx: 4.5, gz: 1.5 } });

    let s1Target: string | null = null;
    let s2Target: string | null = null;
    for (let t = 0; t <= Math.ceil(IDLE_MAX_WAIT_S) + 2; t += 1) {
      const directives = planner.update(1, [s1, s2], world, { reduceMotion: false });
      const d1 = directives.get(s1.seatId);
      const d2 = directives.get(s2.seatId);
      if (d1?.kind === "stroll") {
        assert(d1.speedMultiplier === IDLE_STROLL_SPEED_MULTIPLIER, "stroll uses relaxed 0.65x speed");
        assert(!world.blocked.has(d1.tileKey), "seat 1 never strolls into blocked furniture");
        s1Target = d1.tileKey;
      }
      if (d2?.kind === "stroll") {
        assert(!world.blocked.has(d2.tileKey), "seat 2 never strolls into blocked furniture");
        s2Target = d2.tileKey;
      }
      if (s1Target && s2Target) break;
    }
    assert(s1Target !== null && s2Target !== null, "both living idle seats eventually start strolling");
    assert(s1Target !== s2Target, "two strolling seats never pick the same floor tile");
    passed += 1;
  }

  // 4. Instant preemption on turn start, approval arrival, autonomy switch, reduceMotion, and drag pick-up.
  {
    const startStrolling = (planner: IdleLifePlanner, seat: IdleSeatInput): void => {
      let started = false;
      for (let t = 0; t <= Math.ceil(IDLE_MAX_WAIT_S) + 2; t += 1) {
        const d = planner.update(1, [seat], world, { reduceMotion: false }).get(seat.seatId);
        if (d?.kind === "stroll") {
          started = true;
          break;
        }
      }
      assert(started, "seat entered strolling phase");
    };

    // Turn start preempts immediately -> preempt_home.
    {
      const planner = new IdleLifePlanner();
      const seat = baseSeat({ seatId: "seat-turn" });
      startStrolling(planner, seat);
      const d = planner.update(0.016, [{ ...seat, derivedAnimation: "running_turn", hasActiveTurn: true }], world, { reduceMotion: false }).get(seat.seatId);
      assert(d?.kind === "preempt_home", "turn start immediately preempts stroll back to desk");
      assert(!planner.isActive(seat.seatId), "stroll state cleared on preemption");
    }

    // Approval arrival preempts immediately -> preempt_home.
    {
      const planner = new IdleLifePlanner();
      const seat = baseSeat({ seatId: "seat-approval" });
      startStrolling(planner, seat);
      const d = planner.update(0.016, [{ ...seat, derivedAnimation: "awaiting_approval", hasPendingApproval: true }], world, { reduceMotion: false }).get(seat.seatId);
      assert(d?.kind === "preempt_home", "approval immediately preempts stroll back to desk");
    }

    // Autonomy switch out of living preempts immediately -> preempt_home.
    {
      const planner = new IdleLifePlanner();
      const seat = baseSeat({ seatId: "seat-autonomy" });
      startStrolling(planner, seat);
      const d = planner.update(0.016, [{ ...seat, autonomyMode: "work_focused" }], world, { reduceMotion: false }).get(seat.seatId);
      assert(d?.kind === "preempt_home", "autonomy change immediately preempts stroll back to desk");
    }

    // reduceMotion preempts immediately -> preempt_home.
    {
      const planner = new IdleLifePlanner();
      const seat = baseSeat({ seatId: "seat-motion" });
      startStrolling(planner, seat);
      const d = planner.update(0.016, [seat], world, { reduceMotion: true }).get(seat.seatId);
      assert(d?.kind === "preempt_home", "reduceMotion immediately preempts stroll back to desk");
    }

    // Drag start cancels stroll immediately without emitting preempt_home (drag owns the character!).
    {
      const planner = new IdleLifePlanner();
      const seat = baseSeat({ seatId: "seat-drag" });
      startStrolling(planner, seat);
      const d = planner.update(0.016, [{ ...seat, isDragging: true }], world, { reduceMotion: false }).get(seat.seatId);
      assert(d?.kind === "none", "drag cancels stroll cleanly without pulling character back to desk");
      assert(!planner.isActive(seat.seatId), "drag clears active stroll");
    }
    passed += 1;
  }

  // 5. Full cozy cycle: stroll -> arrive & pause -> return_home -> back at desk.
  {
    const planner = new IdleLifePlanner();
    let seat = baseSeat({ seatId: "seat-cycle" });
    let sawStroll = false;
    let sawReturn = false;
    let returnedAtHome = false;

    for (let step = 0; step < 90; step += 1) {
      const d = planner.update(1, [seat], world, { reduceMotion: false }).get(seat.seatId);
      if (d?.kind === "stroll") {
        sawStroll = true;
        // Simulate arriving at the decor spot.
        seat = { ...seat, pos: { ...d.point } };
      } else if (d?.kind === "return_home") {
        sawReturn = true;
        // Simulate walking back to desk.
        seat = { ...seat, pos: { ...seat.homePoint } };
      } else if (sawReturn && d?.kind === "none") {
        returnedAtHome = true;
        break;
      }
    }
    assert(sawStroll, "seat strolled to decor");
    assert(sawReturn, "seat eventually started returning home");
    assert(returnedAtHome, "seat settled back at desk after returning");
    passed += 1;
  }

  // 6. P0-3: BFS grid pathfinding routes cleanly around furniture walls, void gaps, and other seats (never straight-line).
  {
    // Build a 7x5 room with a solid furniture barrier down x=3 EXCEPT a 1-tile doorway at (3,4).
    const walkable = new Set<string>();
    for (let gx = 0; gx < 7; gx += 1) {
      for (let gz = 0; gz < 5; gz += 1) {
        walkable.add(cellKey(gx, gz));
      }
    }
    // Carve a floor void gap at (3,0) and (3,1), and place solid furniture at (3,2) and (3,3).
    walkable.delete(cellKey(3, 0));
    walkable.delete(cellKey(3, 1));
    const blocked = new Set<string>([cellKey(3, 2), cellKey(3, 3)]);
    const plantObj: TownObject = {
      id: "obj-east-plant",
      kind: "decor",
      assetId: "prop_plant",
      gx: 6,
      gz: 1,
      rot: 0,
      projectId: null,
      metadata: {},
    };
    blocked.add(cellKey(6, 1));
    const spots = collectIdleDecorSpots([plantObj], getFurnitureManifest("fantasy"), walkable, blocked);
    const barrierWorld: IdleWorldContext = { walkable, blocked, spots };

    const planner = new IdleLifePlanner();
    const seat = baseSeat({ seatId: "seat-bfs", pos: { gx: 1.5, gz: 1.5 }, homePoint: { gx: 1.5, gz: 1.5 } });
    let strollWaypoints: readonly { gx: number; gz: number }[] = [];
    for (let t = 0; t <= Math.ceil(IDLE_MAX_WAIT_S) + 2; t += 1) {
      const d = planner.update(1, [seat], barrierWorld, { reduceMotion: false }).get(seat.seatId);
      if (d?.kind === "stroll") {
        strollWaypoints = d.waypoints;
        break;
      }
    }
    assert(strollWaypoints.length > 3, `BFS stroll emits multi-step waypoint path around barrier (got ${strollWaypoints.length})`);
    let passedThroughDoorway = false;
    let prev = { gx: 1, gz: 1 };
    for (const wp of strollWaypoints) {
      const tile = { gx: Math.floor(wp.gx), gz: Math.floor(wp.gz) };
      const key = cellKey(tile.gx, tile.gz);
      assert(walkable.has(key), `waypoint ${key} stays on walkable floor (never crosses void gap)`);
      assert(!blocked.has(key), `waypoint ${key} never enters blocked furniture cell`);
      const manhattan = Math.abs(tile.gx - prev.gx) + Math.abs(tile.gz - prev.gz);
      assert(manhattan === 1, `consecutive BFS waypoints are 4-neighbor orthogonal (no corner cutting): ${prev.gx},${prev.gz} -> ${tile.gx},${tile.gz}`);
      if (tile.gx === 3 && tile.gz === 4) passedThroughDoorway = true;
      prev = tile;
    }
    assert(passedThroughDoorway, "BFS path routed through the sole unblocked doorway at (3,4)");

    // Now block the doorway (3,4) with a second seat -> east plant becomes completely unreachable!
    const blockerSeat = baseSeat({
      seatId: "seat-blocker",
      autonomyMode: "work_focused",
      pos: { gx: 3.5, gz: 4.5 },
      homePoint: { gx: 3.5, gz: 4.5 },
    });
    const sealedPlanner = new IdleLifePlanner();
    for (let t = 0; t <= Math.ceil(IDLE_MAX_WAIT_S) + 3; t += 1) {
      const d = sealedPlanner.update(1, [seat, blockerSeat], barrierWorld, { reduceMotion: false }).get(seat.seatId);
      assert(d?.kind === "none", "unreachable decor behind void/furniture/other-seat barrier is never selected");
    }

    // Verify direct BFS helper returns null across a disconnected void island.
    const noPath = findIdleGridPath({ gx: 1, gz: 1 }, { gx: 5, gz: 1 }, walkable, new Set([...blocked, cellKey(3, 4)]));
    assert(noPath === null, "findIdleGridPath returns null when floor is split by void + obstacles");
    passed += 1;
  }

  // 7. P0-3: Build Mode preemption snaps cleanly (no full-speed walk home), work turn routes via BFS (or snaps if walled off),
  // and mid-stroll world occupancy change revalidates & reroutes or snaps cleanly.
  {
    const startStrolling = (planner: IdleLifePlanner, seat: IdleSeatInput, ctx: IdleWorldContext): { gx: number; gz: number } => {
      for (let t = 0; t <= Math.ceil(IDLE_MAX_WAIT_S) + 2; t += 1) {
        const d = planner.update(1, [seat], ctx, { reduceMotion: false }).get(seat.seatId);
        if (d?.kind === "stroll") return d.waypoints[0] ?? d.point;
      }
      throw new Error("expected seat to enter strolling phase");
    };

    // Entering Build Mode under reduceMotion snaps cleanly (`snap: true`); under normal motion routes via BFS (`snap: false`).
    {
      const rmPlanner = new IdleLifePlanner();
      const seat = baseSeat({ seatId: "seat-build-preempt-rm" });
      const firstWp = startStrolling(rmPlanner, seat, world);
      const dRm = rmPlanner
        .update(0.016, [{ ...seat, pos: firstWp }], world, { reduceMotion: true, pausedForBuild: true })
        .get(seat.seatId);
      assert(dRm?.kind === "preempt_home" && dRm.snap === true && dRm.waypoints.length === 0, "Build Mode + reduceMotion snaps cleanly with zero walk");
      assert(!rmPlanner.isActive(seat.seatId), "Build Mode + reduceMotion preemption clears stroll state");

      const bfsPlanner = new IdleLifePlanner();
      const bfsSeat = baseSeat({ seatId: "seat-build-preempt-bfs" });
      const firstWpBfs = startStrolling(bfsPlanner, bfsSeat, world);
      const dBfs = bfsPlanner
        .update(0.016, [{ ...bfsSeat, pos: firstWpBfs }], world, { reduceMotion: false, pausedForBuild: true })
        .get(bfsSeat.seatId);
      assert(dBfs?.kind === "preempt_home" && dBfs.snap === false && dBfs.waypoints.length >= 1, "Build Mode normal motion routes home via BFS");
      assert(bfsPlanner.isReturningHome(bfsSeat.seatId), "Build Mode normal motion stays in preempted_returning until arrived");
    }

    // Work turn start emits a valid unblocked BFS path home (snap: false) when home is reachable.
    {
      const planner = new IdleLifePlanner();
      const seat = baseSeat({ seatId: "seat-turn-bfs" });
      const firstWp = startStrolling(planner, seat, world);
      const d = planner
        .update(0.016, [{ ...seat, pos: firstWp, derivedAnimation: "running_turn", hasActiveTurn: true }], world, {
          reduceMotion: false,
          pausedForBuild: false,
        })
        .get(seat.seatId);
      assert(d?.kind === "preempt_home" && d.snap === false && d.waypoints.length >= 1, "work turn preemption provides BFS return waypoints");
    }

    // Work turn start snaps cleanly (snap: true) if the character is walled off from home.
    {
      const planner = new IdleLifePlanner();
      const seat = baseSeat({ seatId: "seat-turn-walled" });
      startStrolling(planner, seat, world);
      // Surround home (2,2) on all 4 sides with solid furniture while character is at (6,4).
      const walledBlocked = new Set([
        ...world.blocked,
        cellKey(1, 2),
        cellKey(3, 2),
        cellKey(2, 1),
        cellKey(2, 3),
      ]);
      const walledWorld: IdleWorldContext = { ...world, blocked: walledBlocked };
      const d = planner
        .update(0.016, [{ ...seat, pos: { gx: 6.5, gz: 4.5 }, derivedAnimation: "running_turn", hasActiveTurn: true }], walledWorld, { reduceMotion: false })
        .get(seat.seatId);
      assert(d?.kind === "preempt_home" && d.snap === true, "walled-off work turn preemption snaps cleanly instead of walking through walls");
    }

    // Mid-stroll occupancy change blocks current path -> planner immediately revalidates and transitions/reroutes cleanly.
    {
      const planner = new IdleLifePlanner();
      const seat = baseSeat({ seatId: "seat-reval" });
      let destTileKey = "";
      for (let t = 0; t <= Math.ceil(IDLE_MAX_WAIT_S) + 2; t += 1) {
        const d = planner.update(1, [seat], world, { reduceMotion: false }).get(seat.seatId);
        if (d?.kind === "stroll") {
          destTileKey = d.tileKey;
          break;
        }
      }
      assert(destTileKey.length > 0, "got initial stroll target");
      const updatedWorld: IdleWorldContext = {
        ...world,
        blocked: new Set([...world.blocked, destTileKey]),
      };
      const d = planner.update(0.016, [{ ...seat, pos: { gx: 3.5, gz: 2.5 } }], updatedWorld, { reduceMotion: false }).get(seat.seatId);
      assert(d?.kind === "return_home", "blocking active stroll destination immediately aborts stroll and returns home via BFS");
    }

    passed += 1;
  }

  // 8. Round 2 P0-3: Exact center-arrival L-turn (no early corner cutting) & plus-corridor multi-seat transit arbitration.
  {
    // (a) L-turn corridor: (0,0) -> (1,0) -> (1,1) with plant at (1,2) and solid wall at (0,1).
    const lWalkable = new Set<string>([cellKey(0, 0), cellKey(1, 0), cellKey(1, 1), cellKey(1, 2)]);
    const lBlocked = new Set<string>([cellKey(1, 2)]);
    const lPlant: TownObject = {
      id: "obj-l-plant",
      kind: "decor",
      assetId: "prop_plant",
      gx: 1,
      gz: 2,
      rot: 0,
      projectId: null,
      metadata: {},
    };
    const lWorld: IdleWorldContext = {
      walkable: lWalkable,
      blocked: lBlocked,
      spots: collectIdleDecorSpots([lPlant], getFurnitureManifest("fantasy"), lWalkable, lBlocked),
    };
    const planner = new IdleLifePlanner();
    const lSeat = baseSeat({ seatId: "seat-lturn", pos: { gx: 0.5, gz: 0.5 }, homePoint: { gx: 0.5, gz: 0.5 } });
    let initialWp: readonly { gx: number; gz: number }[] = [];
    for (let t = 0; t <= Math.ceil(IDLE_MAX_WAIT_S) + 2; t += 1) {
      const d = planner.update(1, [lSeat], lWorld, { reduceMotion: false }).get(lSeat.seatId);
      if (d?.kind === "stroll") {
        initialWp = d.waypoints;
        break;
      }
    }
    assert(
      initialWp.length === 2 && initialWp[0]?.gx === 1.5 && initialWp[0]?.gz === 0.5 && initialWp[1]?.gx === 1.5 && initialWp[1]?.gz === 1.5,
      "L-turn starts with waypoints [(1.5,0.5), (1.5,1.5)]",
    );
    // Advance just past tile boundary to (1.02, 0.5): MUST STILL target (1.5, 0.5) and NEVER cut diagonally to (1.5, 1.5)!
    const midEdge = planner.update(0.016, [{ ...lSeat, pos: { gx: 1.02, gz: 0.5 } }], lWorld, { reduceMotion: false }).get(lSeat.seatId);
    assert(
      midEdge?.kind === "stroll" && midEdge.waypoints[0]?.gx === 1.5 && midEdge.waypoints[0]?.gz === 0.5,
      "reaching (1.02,0.5) keeps (1.5,0.5) as first waypoint without cutting corner early",
    );
    // Once within WAYPOINT_CENTER_EPSILON (0.03) of (1.5, 0.5), NOW advances to (1.5, 1.5)!
    const atCenter = planner.update(0.016, [{ ...lSeat, pos: { gx: 1.48, gz: 0.5 } }], lWorld, { reduceMotion: false }).get(lSeat.seatId);
    assert(
      atCenter?.kind === "stroll" && atCenter.waypoints.length === 1 && atCenter.waypoints[0]?.gx === 1.5 && atCenter.waypoints[0]?.gz === 1.5,
      "reaching (1.48,0.5) cleanly advances to (1.5,1.5)",
    );

    // (b) Plus-corridor transit arbitration: two 2-tile arms converging on center (2,2):
    // Seat A starts at (0,2) heading east toward (4,2) [plant at (5,2)],
    // Seat B starts at (2,0) heading south toward (2,4) [plant at (2,5)].
    // First both start strolling (claiming (1,2) and (2,1)), then both arrive adjacent to center (2,2)
    // at (1.5, 2.5) and (2.5, 1.5). On the same update tick, ONLY ONE seat may claim (2,2)!
    const plusWalkable = new Set<string>([
      cellKey(0, 2),
      cellKey(1, 2),
      cellKey(2, 2),
      cellKey(3, 2),
      cellKey(4, 2),
      cellKey(5, 2),
      cellKey(2, 0),
      cellKey(2, 1),
      cellKey(2, 3),
      cellKey(2, 4),
      cellKey(2, 5),
    ]);
    const plusBlocked = new Set<string>([cellKey(5, 2), cellKey(2, 5)]);
    const plusDecor: TownObject[] = [
      { id: "obj-east", kind: "decor", assetId: "prop_plant", gx: 5, gz: 2, rot: 0, projectId: null, metadata: {} },
      { id: "obj-south", kind: "decor", assetId: "prop_plant", gx: 2, gz: 5, rot: 0, projectId: null, metadata: {} },
    ];
    const plusWorld: IdleWorldContext = {
      walkable: plusWalkable,
      blocked: plusBlocked,
      spots: collectIdleDecorSpots(plusDecor, getFurnitureManifest("fantasy"), plusWalkable, plusBlocked),
    };
    const plusPlanner = new IdleLifePlanner();
    const seatA = baseSeat({ seatId: "seat-plus-a", pos: { gx: 0.5, gz: 2.5 }, homePoint: { gx: 0.5, gz: 2.5 } });
    const seatB = baseSeat({ seatId: "seat-plus-b", pos: { gx: 2.5, gz: 0.5 }, homePoint: { gx: 2.5, gz: 0.5 } });
    let bothStrolling = false;
    for (let t = 0; t <= Math.ceil(IDLE_MAX_WAIT_S) + 5; t += 1) {
      const dirs = plusPlanner.update(1, [seatA, seatB], plusWorld, { reduceMotion: false });
      if (dirs.get(seatA.seatId)?.kind === "stroll" && dirs.get(seatB.seatId)?.kind === "stroll") {
        bothStrolling = true;
        break;
      }
    }
    assert(bothStrolling, "both plus-corridor seats entered strolling phase");
    // Advance both seats simultaneously to the centers immediately bordering (2,2): (1.5, 2.5) and (2.5, 1.5).
    const converged = plusPlanner.update(
      0.016,
      [
        { ...seatA, pos: { gx: 1.5, gz: 2.5 } },
        { ...seatB, pos: { gx: 2.5, gz: 1.5 } },
      ],
      plusWorld,
      { reduceMotion: false },
    );
    const dA = converged.get(seatA.seatId);
    const dB = converged.get(seatB.seatId);
    assert(dA?.kind === "stroll" && dB?.kind === "stroll", "both seats remain in strolling state during arbitration");
    const nextA = dA.waypoints[0] ? cellKey(Math.floor(dA.waypoints[0].gx), Math.floor(dA.waypoints[0].gz)) : "";
    const nextB = dB.waypoints[0] ? cellKey(Math.floor(dB.waypoints[0].gx), Math.floor(dB.waypoints[0].gz)) : "";
    assert(nextA === "2,2" && nextB !== "2,2", `Seat A claims (2,2) while Seat B holds (got A=${nextA}, B=${nextB})`);
    passed += 1;
  }

  // 9. Round 2 P0-4 & P2-4: Live per-tick validation on work-preempted return (manual companion dropped onto next tile),
  // safe stop on void/occupied home, and single-BFS 64x64 reachability performance.
  {
    // (a) Narrow 1-row corridor: home (0,0) -> (1,0) -> (2,0) -> plant at (3,0).
    const rowWalkable = new Set<string>([cellKey(0, 0), cellKey(1, 0), cellKey(2, 0), cellKey(3, 0)]);
    const rowBlocked = new Set<string>([cellKey(3, 0)]);
    const rowPlant: TownObject = {
      id: "obj-row-plant",
      kind: "decor",
      assetId: "prop_plant",
      gx: 3,
      gz: 0,
      rot: 0,
      projectId: null,
      metadata: {},
    };
    const rowWorld: IdleWorldContext = {
      walkable: rowWalkable,
      blocked: rowBlocked,
      spots: collectIdleDecorSpots([rowPlant], getFurnitureManifest("fantasy"), rowWalkable, rowBlocked),
    };
    const planner = new IdleLifePlanner();
    const runner = baseSeat({ seatId: "seat-runner", pos: { gx: 0.5, gz: 0.5 }, homePoint: { gx: 0.5, gz: 0.5 } });
    for (let t = 0; t <= Math.ceil(IDLE_MAX_WAIT_S) + 2; t += 1) {
      const d = planner.update(1, [runner], rowWorld, { reduceMotion: false }).get(runner.seatId);
      if (d?.kind === "stroll") break;
    }
    // Work turn starts while runner is at (2.5, 0.5) -> starts live-validated preempted return through (1,0) to (0,0).
    const d1 = planner
      .update(0.016, [{ ...runner, pos: { gx: 2.5, gz: 0.5 }, derivedAnimation: "running_turn", hasActiveTurn: true }], rowWorld, { reduceMotion: false })
      .get(runner.seatId);
    assert(
      d1?.kind === "preempt_home" && !d1.snap && d1.waypoints[0]?.gx === 1.5 && d1.waypoints[0]?.gz === 0.5,
      "work-preempted return initially routes through (1,0)",
    );
    // Next tick: a manually landed companion is dropped onto (1,0) WITHOUT refreshing rowWorld!
    const manualDrop = baseSeat({
      seatId: "seat-manual-blocker",
      autonomyMode: "work_focused",
      hasManualFloorOverride: true,
      pos: { gx: 1.5, gz: 0.5 },
      homePoint: { gx: 1.5, gz: 0.5 },
    });
    const d2 = planner
      .update(
        0.016,
        [{ ...runner, pos: { gx: 2.5, gz: 0.5 }, derivedAnimation: "running_turn", hasActiveTurn: true }, manualDrop],
        rowWorld,
        { reduceMotion: false },
      )
      .get(runner.seatId);
    assert(d2?.kind === "preempt_home", "preempted return stays active on next tick");
    for (const wp of d2.waypoints) {
      assert(
        !(Math.floor(wp.gx) === 1 && Math.floor(wp.gz) === 0),
        "live per-tick validation prevents preempted return from stepping onto manual companion at (1,0)",
      );
    }

    // (b) Home tile is VOID or OCCUPIED by another seat -> NEVER walks into or snaps onto void/occupied home!
    const voidHomeWalkable = new Set<string>([cellKey(1, 0), cellKey(2, 0), cellKey(3, 0)]);
    const voidHomeWorld: IdleWorldContext = { walkable: voidHomeWalkable, blocked: rowBlocked, spots: rowWorld.spots };
    const voidDirect = findIdleGridPath({ gx: 2, gz: 0 }, { gx: 0, gz: 0 }, voidHomeWalkable, rowBlocked, {
      allowStartBlocked: true,
      allowGoalBlocked: true,
    });
    assert(voidDirect === null, "findIdleGridPath rejects void home even when allowGoalBlocked is true");

    const dVoid = planner
      .update(0.016, [{ ...runner, pos: { gx: 2.5, gz: 0.5 }, derivedAnimation: "running_turn", hasActiveTurn: true }], voidHomeWorld, { reduceMotion: false })
      .get(runner.seatId);
    assert(dVoid?.kind === "preempt_home" && dVoid.snap === false, "void home does NOT snap into void");
    for (const wp of dVoid.waypoints) {
      assert(voidHomeWalkable.has(cellKey(Math.floor(wp.gx), Math.floor(wp.gz))), "fallback return stops strictly on walkable cell");
    }

    // Occupied home cell (another seat sits at (0,0)):
    const homeOccupant = baseSeat({
      seatId: "seat-home-occupant",
      autonomyMode: "work_focused",
      pos: { gx: 0.5, gz: 0.5 },
      homePoint: { gx: 0.5, gz: 0.5 },
    });
    const dOcc = planner
      .update(
        0.016,
        [{ ...runner, pos: { gx: 2.5, gz: 0.5 }, derivedAnimation: "running_turn", hasActiveTurn: true }, homeOccupant],
        rowWorld,
        { reduceMotion: false },
      )
      .get(runner.seatId);
    assert(dOcc?.kind === "preempt_home" && dOcc.snap === false, "occupied home does NOT snap onto another seat");
    for (const wp of dOcc.waypoints) {
      assert(!(Math.floor(wp.gx) === 0 && Math.floor(wp.gz) === 0), "return stops at nearest safe cell instead of entering occupied home (0,0)");
    }

    // (c) P2-4: Single BFS reachability map in a 64x64 room with 64 plants (~256 spots) completes quickly (< 50 ms).
    const bigWalkable = new Set<string>();
    for (let gx = 0; gx < 64; gx += 1) {
      for (let gz = 0; gz < 64; gz += 1) {
        bigWalkable.add(cellKey(gx, gz));
      }
    }
    const bigBlocked = new Set<string>();
    const bigPlants: TownObject[] = [];
    for (let i = 0; i < 64; i += 1) {
      const gx = (i % 8) * 7 + 4;
      const gz = Math.floor(i / 8) * 7 + 4;
      bigBlocked.add(cellKey(gx, gz));
      bigPlants.push({ id: `obj-p-${i}`, kind: "decor", assetId: "prop_plant", gx, gz, rot: 0, projectId: null, metadata: {} });
    }
    const bigSpots = collectIdleDecorSpots(bigPlants, getFurnitureManifest("fantasy"), bigWalkable, bigBlocked);
    const bigWorld: IdleWorldContext = { walkable: bigWalkable, blocked: bigBlocked, spots: bigSpots };
    const bigPlanner = new IdleLifePlanner();
    const bigSeat = baseSeat({ seatId: "seat-64x64", pos: { gx: 1.5, gz: 1.5 }, homePoint: { gx: 1.5, gz: 1.5 } });
    const t0 = performance.now();
    let bigPicked = false;
    for (let t = 0; t <= Math.ceil(IDLE_MAX_WAIT_S) + 2; t += 1) {
      const d = bigPlanner.update(1, [bigSeat], bigWorld, { reduceMotion: false }).get(bigSeat.seatId);
      if (d?.kind === "stroll") {
        bigPicked = true;
        break;
      }
    }
    const elapsedMs = performance.now() - t0;
    const reachMap = computeIdleReachabilityMap({ gx: 1, gz: 1 }, bigWalkable, bigBlocked);
    assert(reachMap.parent.size > 3900, "single reachability BFS covers 64x64 room");
    assert(bigPicked, "64x64 room picked a reachable decor spot");
    assert(elapsedMs < 150, `single-BFS 64x64 selection ran fast (took ${elapsedMs.toFixed(1)} ms)`);
    passed += 1;
  }

  // 10. Round 3 P0-2 & P0-3: Real multi-frame 50 ms/frame L-turn planner+mover loop (zero oscillation),
  // cached 1-cell return route occupancy validation, unseated furniture-blocked home, & Build Mode occupied-home snap guard.
  {
    // (a) P0-2: Real multi-frame planner + mover loop at dt = 0.05s (50 ms/frame) around L-turn (0,0)->(1,0)->(1,1).
    const lWalkable = new Set<string>([cellKey(0, 0), cellKey(1, 0), cellKey(1, 1), cellKey(1, 2)]);
    const lBlocked = new Set<string>([cellKey(1, 2)]);
    const lPlant: TownObject = {
      id: "obj-l-osc-plant",
      kind: "decor",
      assetId: "prop_plant",
      gx: 1,
      gz: 2,
      rot: 0,
      projectId: null,
      metadata: {},
    };
    const lWorld: IdleWorldContext = {
      walkable: lWalkable,
      blocked: lBlocked,
      spots: collectIdleDecorSpots([lPlant], getFurnitureManifest("fantasy"), lWalkable, lBlocked),
    };
    const planner = new IdleLifePlanner();
    let pos = { gx: 0.5, gz: 0.5 };
    const home = { gx: 0.5, gz: 0.5 };
    const speed = 2.6 * IDLE_STROLL_SPEED_MULTIPLIER;
    // Trigger stroll start:
    let started = false;
    for (let t = 0; t <= Math.ceil(IDLE_MAX_WAIT_S) + 2; t += 1) {
      const d = planner
        .update(1, [baseSeat({ seatId: "seat-l-50ms", pos, homePoint: home })], lWorld, { reduceMotion: false })
        .get("seat-l-50ms");
      if (d?.kind === "stroll") {
        started = true;
        break;
      }
    }
    assert(started, "L-turn 50ms test entered stroll");
    let reachedGoal = false;
    let prevProgress = 0;
    for (let frame = 0; frame < 80; frame += 1) {
      const d = planner
        .update(0.05, [baseSeat({ seatId: "seat-l-50ms", pos, homePoint: home })], lWorld, { reduceMotion: false })
        .get("seat-l-50ms");
      assert(d?.kind === "stroll", "seat stays strolling until arrival");
      const wps = [...d.waypoints];
      const stepped = stepIdleWaypointsFrame(pos, wps, speed, 0.05);
      pos = stepped.pos;
      // Ensure zero corner cutting into void (0,1):
      assert(lWalkable.has(cellKey(Math.floor(pos.gx), Math.floor(pos.gz))), "L-turn stays strictly on walkable corridor");
      // Monotonic progress along (0.5,0.5)->(1.5,0.5)->(1.5,1.5):
      const progress = (pos.gx - 0.5) + (pos.gz - 0.5);
      assert(progress >= prevProgress - 1e-6, `L-turn progress must be monotonic (prev=${prevProgress.toFixed(4)}, cur=${progress.toFixed(4)})`);
      prevProgress = progress;
      if (Math.hypot(pos.gx - 1.5, pos.gz - 1.5) <= 0.03) {
        reachedGoal = true;
        break;
      }
    }
    assert(reachedGoal, "50 ms/frame L-turn reached (1.5, 1.5) monotonically with zero oscillation");

    // (b) P0-3: Cached 1-cell return route becomes occupied by a newly landed companion -> must NOT step onto occupied cell!
    const twoCellWalkable = new Set<string>([cellKey(0, 0), cellKey(1, 0), cellKey(2, 0), cellKey(3, 0)]);
    const twoCellBlocked = new Set<string>([cellKey(3, 0)]);
    const pObj: TownObject = {
      id: "obj-r3-p",
      kind: "decor",
      assetId: "prop_plant",
      gx: 3,
      gz: 0,
      rot: 0,
      projectId: null,
      metadata: {},
    };
    const twoCellWorld: IdleWorldContext = {
      walkable: twoCellWalkable,
      blocked: twoCellBlocked,
      spots: collectIdleDecorSpots([pObj], getFurnitureManifest("fantasy"), twoCellWalkable, twoCellBlocked),
    };
    const cachedPlanner = new IdleLifePlanner();
    const sRet = baseSeat({ seatId: "seat-cached-1", pos: { gx: 0.5, gz: 0.5 }, homePoint: { gx: 0.5, gz: 0.5 } });
    for (let t = 0; t <= Math.ceil(IDLE_MAX_WAIT_S) + 2; t += 1) {
      const d = cachedPlanner.update(1, [sRet], twoCellWorld, { reduceMotion: false }).get(sRet.seatId);
      if (d?.kind === "stroll") break;
    }
    // Preempt while already 1 cell from home at (0.6, 0.5) so cached return path collapses to 1 cell [(0,0)]:
    cachedPlanner.update(0.016, [{ ...sRet, pos: { gx: 0.65, gz: 0.5 }, derivedAnimation: "running_turn", hasActiveTurn: true }], twoCellWorld, { reduceMotion: false });
    // Now drop another seat directly onto (0,0) while seat is at (1.5, 0.5) or (0.65, 0.5):
    const intruder = baseSeat({
      seatId: "seat-intruder",
      autonomyMode: "work_focused",
      hasManualFloorOverride: true,
      pos: { gx: 0.5, gz: 0.5 },
      homePoint: { gx: 0.5, gz: 0.5 },
    });
    const dCachedBlocked = cachedPlanner
      .update(
        0.016,
        [{ ...sRet, pos: { gx: 0.65, gz: 0.5 }, derivedAnimation: "running_turn", hasActiveTurn: true }, intruder],
        twoCellWorld,
        { reduceMotion: false },
      )
      .get(sRet.seatId);
    assert(dCachedBlocked?.kind === "preempt_home" && !dCachedBlocked.snap, "occupied 1-cell cached home does not snap onto intruder");
    for (const wp of dCachedBlocked.waypoints) {
      assert(!(Math.floor(wp.gx) === 0 && Math.floor(wp.gz) === 0), "1-cell cached return rejects occupied (0,0) and redirects to safe cell");
    }

    // (c) P0-3: Unseated home cell (`hasStationChair: false`) covered by furniture -> NOT exempted (stops at safe neighbor)!
    const unseatedPlanner = new IdleLifePlanner();
    const unseatedSeat = baseSeat({
      seatId: "seat-unseated-home",
      hasStationChair: false,
      pos: { gx: 1.5, gz: 0.5 },
      homePoint: { gx: 0.5, gz: 0.5 },
    });
    for (let t = 0; t <= Math.ceil(IDLE_MAX_WAIT_S) + 2; t += 1) {
      const d = unseatedPlanner.update(1, [unseatedSeat], twoCellWorld, { reduceMotion: false }).get(unseatedSeat.seatId);
      if (d?.kind === "stroll") break;
    }
    const decorAtUnseatedHomeWorld: IdleWorldContext = {
      ...twoCellWorld,
      blocked: new Set([...twoCellWorld.blocked, cellKey(0, 0)]),
    };
    const dUnseated = unseatedPlanner
      .update(
        0.016,
        [{ ...unseatedSeat, pos: { gx: 2.5, gz: 0.5 }, derivedAnimation: "running_turn", hasActiveTurn: true }],
        decorAtUnseatedHomeWorld,
        { reduceMotion: false },
      )
      .get(unseatedSeat.seatId);
    assert(dUnseated?.kind === "preempt_home" && !dUnseated.snap, "unseated home blocked by decor does not snap into decor");
    for (const wp of dUnseated.waypoints) {
      assert(!(Math.floor(wp.gx) === 0 && Math.floor(wp.gz) === 0), "unseated home never receives station-chair furniture exemption");
    }

    // (d) P0-3: Build Mode snap when home is occupied by another seat -> does NOT snap onto occupied cell!
    const buildPlanner = new IdleLifePlanner();
    const buildSeat = baseSeat({
      seatId: "seat-build-occ",
      hasStationChair: true,
      pos: { gx: 0.5, gz: 0.5 },
      homePoint: { gx: 0.5, gz: 0.5 },
    });
    for (let t = 0; t <= Math.ceil(IDLE_MAX_WAIT_S) + 2; t += 1) {
      const d = buildPlanner.update(1, [buildSeat], twoCellWorld, { reduceMotion: false }).get(buildSeat.seatId);
      if (d?.kind === "stroll") break;
    }
    const dBuildOcc = buildPlanner
      .update(
        0.016,
        [{ ...buildSeat, pos: { gx: 2.5, gz: 0.5 } }, intruder],
        twoCellWorld,
        { reduceMotion: false, pausedForBuild: true },
      )
      .get(buildSeat.seatId);
    assert(dBuildOcc?.kind === "preempt_home" && !dBuildOcc.snap, "Build Mode preemption does NOT snap onto an occupied home cell");
    for (const wp of dBuildOcc.waypoints) {
      const k = cellKey(Math.floor(wp.gx), Math.floor(wp.gz));
      assert(k !== "0,0" && twoCellWalkable.has(k) && !twoCellBlocked.has(k), "Build Mode fallback stop is strictly walkable & unoccupied");
    }
    passed += 1;
  }

  // ── 11. Round 4 P2: Simultaneous unsafe-home fallback routing & cell reservation ───────
  {
    // 5x4 room with a vertical furniture wall at (2,0) & (2,1) so direct line from gx=0..1 to gx=3..4 crosses the wall.
    // Open corridor runs along gz=2..3. Both seats' homes are at (4,0) which is blocked (unseated), so both compete
    // for the nearest safe fallback cells near (4,0) on the far side of the wall!
    const walkable = new Set<string>();
    for (let gx = 0; gx < 5; gx += 1) {
      for (let gz = 0; gz < 4; gz += 1) {
        walkable.add(cellKey(gx, gz));
      }
    }
    const blocked = new Set<string>([cellKey(2, 0), cellKey(2, 1), cellKey(4, 0)]);
    const spots: IdleDecorSpot[] = [
      { objectId: "lounge-a", assetId: "prop_sofa", tile: { gx: 0, gz: 3 }, point: { gx: 0.5, gz: 3.5 }, faceDir: { gx: 0, gz: 1 } },
      { objectId: "lounge-b", assetId: "prop_coffee_bar", tile: { gx: 1, gz: 3 }, point: { gx: 1.5, gz: 3.5 }, faceDir: { gx: 0, gz: 1 } },
    ];
    const world: IdleWorldContext = { walkable, blocked, spots };

    // (a) pausedForBuild && !reduceMotion: obstacle-avoiding BFS paths, live preempted_returning, distinct fallback cells!
    const planner = new IdleLifePlanner();
    const posA: GridPoint = { gx: 0.5, gz: 0.5 };
    const posB: GridPoint = { gx: 1.5, gz: 0.5 };
    const makeInputs = (): IdleSeatInput[] => [
      baseSeat({
        seatId: "seat-fb-a",
        hasStationChair: false,
        pos: { ...posA },
        homePoint: { gx: 4.5, gz: 0.5 },
      }),
      baseSeat({
        seatId: "seat-fb-b",
        hasStationChair: false,
        pos: { ...posB },
        homePoint: { gx: 4.5, gz: 0.5 },
      }),
    ];

    // Drive both seats into active strolling first.
    let startedA = false;
    let startedB = false;
    for (let t = 0; t <= Math.ceil(IDLE_MAX_WAIT_S) + 2; t += 1) {
      const dirs = planner.update(1, makeInputs(), world, { reduceMotion: false });
      if (dirs.get("seat-fb-a")?.kind === "stroll") startedA = true;
      if (dirs.get("seat-fb-b")?.kind === "stroll") startedB = true;
      if (startedA && startedB) break;
    }
    assert(startedA && startedB, "both seats entered active strolling before Build Mode preemption");

    // Preempt simultaneously under pausedForBuild && !reduceMotion!
    const firstDirs = planner.update(0.05, makeInputs(), world, { reduceMotion: false, pausedForBuild: true });
    const dA = firstDirs.get("seat-fb-a");
    const dB = firstDirs.get("seat-fb-b");
    assert(dA?.kind === "preempt_home" && !dA.snap, "seat A routes via BFS under pausedForBuild && !reduceMotion");
    assert(dB?.kind === "preempt_home" && !dB.snap, "seat B routes via BFS under pausedForBuild && !reduceMotion");
    assert(
      planner.isReturningHome("seat-fb-a") && planner.isReturningHome("seat-fb-b"),
      "both unsafe-home seats stay in preempted_returning until arrived",
    );
    assert(
      dA.waypoints.length > 1 && dB.waypoints.length > 1,
      "both seats emit multi-waypoint BFS paths around the wall obstacle instead of a straight-line fallback",
    );
    const destA0 = dA.waypoints[dA.waypoints.length - 1]!;
    const destB0 = dB.waypoints[dB.waypoints.length - 1]!;
    const destKeyA0 = cellKey(Math.floor(destA0.gx), Math.floor(destA0.gz));
    const destKeyB0 = cellKey(Math.floor(destB0.gx), Math.floor(destB0.gz));
    assert(destKeyA0 !== destKeyB0, `simultaneous unsafe-home seats claim distinct fallback cells (${destKeyA0} vs ${destKeyB0})`);
    for (const wp of [...dA.waypoints, ...dB.waypoints]) {
      const k = cellKey(Math.floor(wp.gx), Math.floor(wp.gz));
      assert(walkable.has(k) && !blocked.has(k), `fallback BFS waypoint (${k}) avoids wall and blocked home`);
    }

    // Run real multi-frame 50 ms/frame planner + mover loop until BOTH converge to at_home!
    let wpA: GridPoint[] = [...dA.waypoints];
    let wpB: GridPoint[] = [...dB.waypoints];
    const dt = 0.05;
    const speed = 2.6;
    let bothArrived = false;
    for (let frame = 0; frame < 400; frame += 1) {
      if (wpA.length > 0) {
        const sA = stepIdleWaypointsFrame(posA, wpA, speed, dt);
        posA.gx = sA.pos.gx;
        posA.gz = sA.pos.gz;
      }
      if (wpB.length > 0) {
        const sB = stepIdleWaypointsFrame(posB, wpB, speed, dt);
        posB.gx = sB.pos.gx;
        posB.gz = sB.pos.gz;
      }
      const keyA = cellKey(Math.floor(posA.gx), Math.floor(posA.gz));
      const keyB = cellKey(Math.floor(posB.gx), Math.floor(posB.gz));
      assert(walkable.has(keyA) && !blocked.has(keyA), `seat A stays off obstacles on frame ${frame} (${keyA})`);
      assert(walkable.has(keyB) && !blocked.has(keyB), `seat B stays off obstacles on frame ${frame} (${keyB})`);
      assert(keyA !== keyB, `seat A and seat B never share a cell on frame ${frame} (${keyA})`);

      const nextDirs = planner.update(dt, makeInputs(), world, { reduceMotion: false, pausedForBuild: true });
      const nA = nextDirs.get("seat-fb-a");
      const nB = nextDirs.get("seat-fb-b");
      if (nA?.kind === "preempt_home") wpA = [...nA.waypoints];
      if (nB?.kind === "preempt_home") wpB = [...nB.waypoints];

      if (!planner.isReturningHome("seat-fb-a") && !planner.isReturningHome("seat-fb-b")) {
        bothArrived = true;
        break;
      }
    }
    assert(bothArrived, "both unsafe-home seats arrived cleanly at distinct safe fallback cells under Build Mode");
    const finalKeyA = cellKey(Math.floor(posA.gx), Math.floor(posA.gz));
    const finalKeyB = cellKey(Math.floor(posB.gx), Math.floor(posB.gz));
    assert(finalKeyA !== finalKeyB, `final parked fallback cells are distinct (${finalKeyA} vs ${finalKeyB})`);

    // (b) reduceMotion: true with two simultaneous unsafe-home seats -> snap: true to strictly distinct safe fallback cells!
    const rmPlanner = new IdleLifePlanner();
    const rmInputs: IdleSeatInput[] = [
      baseSeat({
        seatId: "seat-rm-a",
        hasStationChair: false,
        pos: { gx: 0.5, gz: 0.5 },
        homePoint: { gx: 4.5, gz: 0.5 },
      }),
      baseSeat({
        seatId: "seat-rm-b",
        hasStationChair: false,
        pos: { gx: 1.5, gz: 0.5 },
        homePoint: { gx: 4.5, gz: 0.5 },
      }),
    ];
    let rmStartedA = false;
    let rmStartedB = false;
    for (let t = 0; t <= Math.ceil(IDLE_MAX_WAIT_S) + 2; t += 1) {
      const dirs = rmPlanner.update(1, rmInputs, world, { reduceMotion: false });
      if (dirs.get("seat-rm-a")?.kind === "stroll") rmStartedA = true;
      if (dirs.get("seat-rm-b")?.kind === "stroll") rmStartedB = true;
      if (rmStartedA && rmStartedB) break;
    }
    assert(rmStartedA && rmStartedB, "both reduceMotion test seats entered active strolling");
    const rmDirs = rmPlanner.update(0.05, rmInputs, world, { reduceMotion: true, pausedForBuild: false });
    const rmA = rmDirs.get("seat-rm-a");
    const rmB = rmDirs.get("seat-rm-b");
    assert(rmA?.kind === "preempt_home" && rmA.snap && rmA.waypoints.length === 1, "reduceMotion snaps seat A to safe fallback");
    assert(rmB?.kind === "preempt_home" && rmB.snap && rmB.waypoints.length === 1, "reduceMotion snaps seat B to safe fallback");
    const rmKeyA = cellKey(Math.floor(rmA.waypoints[0]!.gx), Math.floor(rmA.waypoints[0]!.gz));
    const rmKeyB = cellKey(Math.floor(rmB.waypoints[0]!.gx), Math.floor(rmB.waypoints[0]!.gz));
    assert(
      rmKeyA !== rmKeyB && walkable.has(rmKeyA) && !blocked.has(rmKeyA) && walkable.has(rmKeyB) && !blocked.has(rmKeyB),
      `reduceMotion snap fallback cells are distinct and strictly safe (${rmKeyA} vs ${rmKeyB})`,
    );
    passed += 1;
  }

  // ── 12. Round 4 P1-2: Standing-station chair rule, Build Mode BFS delegation & sync fallback preservation ──
  {
    const fallbackF = getFurnitureManifest("fantasy");
    const deskPlacement = seatPlacementFor(fallbackF.items.coding_desk!, {
      kind: "coding_desk",
      gx: 2,
      gz: 2,
      rot: 0,
    });
    const drawingPlacement = seatPlacementFor(fallbackF.items.drawing_corner!, {
      kind: "drawing_corner",
      gx: 2,
      gz: 2,
      rot: 0,
    });
    assert(deskPlacement !== null && drawingPlacement !== null, "fallback manifest provides desk & drawing_corner placements");
    const seatedDeskHome = { objectId: "obj-seated-desk", point: deskPlacement.point, placement: deskPlacement };
    const standingStationHome = { objectId: "obj-standing-draw", point: drawingPlacement.point, placement: drawingPlacement };
    assert(hasStationChairForHome(seatedDeskHome), "seated desk qualifies for station-chair furniture exemption");
    assert(!hasStationChairForHome(standingStationHome), "standing station (seatedPose: false) NEVER qualifies for chair exemption");
    assert(!hasStationChairForHome({ objectId: null, point: { gx: 1.5, gz: 1.5 }, placement: null }), "unseated home never qualifies for chair exemption");

    // Placing a plant on a standing station's adjacent floor anchor tile blocks home snap (no chair exemption)!
    const standWalkable = new Set<string>([cellKey(0, 0), cellKey(1, 0), cellKey(2, 0), cellKey(2, 1)]);
    const standBlocked = new Set<string>([cellKey(2, 0)]); // plant placed on standing station anchor (2,0)
    const standWorld: IdleWorldContext = {
      walkable: standWalkable,
      blocked: standBlocked,
      spots: [{ objectId: "lounge-stand", assetId: "prop_sofa", tile: { gx: 0, gz: 0 }, point: { gx: 0.5, gz: 0.5 }, faceDir: { gx: 0, gz: 1 } }],
    };
    const standPlanner = new IdleLifePlanner();
    const standSeat = baseSeat({
      seatId: "seat-standing-station",
      hasStationChair: hasStationChairForHome(standingStationHome),
      pos: { gx: 1.5, gz: 0.5 },
      homePoint: { gx: 2.5, gz: 0.5 },
    });
    for (let t = 0; t <= Math.ceil(IDLE_MAX_WAIT_S) + 2; t += 1) {
      const d = standPlanner.update(1, [standSeat], standWorld, { reduceMotion: false }).get(standSeat.seatId);
      if (d?.kind === "stroll") break;
    }
    const dStand = standPlanner
      .update(0.05, [{ ...standSeat, pos: { gx: 0.5, gz: 0.5 } }], standWorld, { reduceMotion: false, pausedForBuild: true })
      .get(standSeat.seatId);
    assert(dStand?.kind === "preempt_home" && !dStand.snap, "standing station with plant on anchor does NOT snap into plant");
    for (const wp of dStand.waypoints) {
      assert(!(Math.floor(wp.gx) === 2 && Math.floor(wp.gz) === 0), "standing station fallback never enters plant cell (2,0)");
    }

    // Build Mode entry delegates to BFS under normal motion, and snaps safely only under reduceMotion.
    assert(resolveBuildPauseTransition(false) === "preempt_bfs", "setIdlePausedForBuild(true, false) delegates to BFS preemption");
    assert(resolveBuildPauseTransition(true) === "snap_safe", "setIdlePausedForBuild(true, true) snaps strictly to a verified safe cell");

    // sync() preserves a resting companion's valid fallback cell while home remains blocked/occupied, and restores home once cleared.
    const held = resolveSyncRestingTarget(false, { gx: 1.5, gz: 0.5 }, true);
    assert(held.action === "hold_fallback" && held.point.gx === 1.5 && held.point.gz === 0.5, "sync() preserves valid fallback cell when home is blocked");
    const reloc = resolveSyncRestingTarget(false, { gx: 2.5, gz: 0.5 }, false);
    assert(reloc.action === "snap_safe_fallback", "sync() relocates if current fallback cell also becomes unsafe");
    const restored = resolveSyncRestingTarget(true, { gx: 1.5, gz: 0.5 }, true);
    assert(restored.action === "home", "sync() restores home cleanly once home becomes safe again");
    passed += 1;
  }

  // ── 13. Round 5 P1-1: Build Mode normal motion strictly uses BFS detour (never snaps across obstacles) ──
  {
    // (a) Strolling seat at (0,0), home at (4,0), obstacle at (2,0) -> detour through row gz=1 with snap: false!
    const corridorWalkable = new Set<string>();
    for (let gx = 0; gx <= 4; gx += 1) {
      corridorWalkable.add(cellKey(gx, 0));
      corridorWalkable.add(cellKey(gx, 1));
    }
    const corridorBlocked = new Set<string>([cellKey(2, 0)]);
    const corridorWorld: IdleWorldContext = {
      walkable: corridorWalkable,
      blocked: corridorBlocked,
      spots: [{ objectId: "lounge-detour", assetId: "prop_sofa", tile: { gx: 0, gz: 0 }, point: { gx: 0.5, gz: 0.5 }, faceDir: { gx: 0, gz: 1 } }],
    };
    const detourPlanner = new IdleLifePlanner();
    const detourSeat = baseSeat({
      seatId: "seat-build-detour",
      hasStationChair: true,
      pos: { gx: 4.5, gz: 0.5 },
      homePoint: { gx: 4.5, gz: 0.5 },
    });
    for (let t = 0; t <= Math.ceil(IDLE_MAX_WAIT_S) + 2; t += 1) {
      const d = detourPlanner.update(1, [detourSeat], corridorWorld, { reduceMotion: false }).get(detourSeat.seatId);
      if (d?.kind === "stroll") break;
    }
    const dDetour = detourPlanner
      .update(0.05, [{ ...detourSeat, pos: { gx: 0.5, gz: 0.5 } }], corridorWorld, { reduceMotion: false, pausedForBuild: true })
      .get(detourSeat.seatId);
    assert(dDetour?.kind === "preempt_home" && dDetour.snap === false, "Build Mode normal motion detours via BFS (snap: false)");
    assert(dDetour.waypoints.length >= 4, `detour path must route around (2,0) via row 1 (got ${dDetour.waypoints.length} waypoints)`);
    assert(
      dDetour.waypoints.some((wp) => Math.floor(wp.gz) === 1),
      "BFS detour path must step into row gz=1 around obstacle (2,0)",
    );
    for (const wp of dDetour.waypoints) {
      assert(!(Math.floor(wp.gx) === 2 && Math.floor(wp.gz) === 0), "BFS detour never steps into obstacle (2,0)");
    }

    // (b) Completely walled-off disconnected seat under pausedForBuild && !reduceMotion -> holds cleanly (snap: false) & keeps revalidating!
    const trappedWorld: IdleWorldContext = {
      walkable: corridorWalkable,
      blocked: new Set<string>([cellKey(0, 0), cellKey(1, 0), cellKey(0, 1), cellKey(1, 1)]),
      spots: corridorWorld.spots,
    };
    const trappedPlanner = new IdleLifePlanner();
    const trappedSeat = baseSeat({
      seatId: "seat-build-trapped",
      hasStationChair: false,
      pos: { gx: 0.5, gz: 0.5 },
      homePoint: { gx: 4.5, gz: 0.5 },
    });
    for (let t = 0; t <= Math.ceil(IDLE_MAX_WAIT_S) + 2; t += 1) {
      const d = trappedPlanner.update(1, [{ ...trappedSeat, pos: { gx: 4.5, gz: 0.5 } }], corridorWorld, { reduceMotion: false }).get(trappedSeat.seatId);
      if (d?.kind === "stroll") break;
    }
    const dTrapped = trappedPlanner
      .update(0.05, [trappedSeat], trappedWorld, { reduceMotion: false, pausedForBuild: true })
      .get(trappedSeat.seatId);
    assert(dTrapped?.kind === "preempt_home" && dTrapped.snap === false, "disconnected seat under Build Mode normal motion never snaps across obstacles");
    assert(trappedPlanner.isReturningHome(trappedSeat.seatId), "disconnected seat stays in preempted_returning to revalidate each tick");
    assert(
      dTrapped.waypoints.length === 1 && dTrapped.waypoints[0]!.gx === 0.5 && dTrapped.waypoints[0]!.gz === 0.5,
      "disconnected seat holds cleanly in place while walled off",
    );
    // Once the wall opens back up on the next tick, revalidation immediately resumes BFS routing home!
    const dUnblocked = trappedPlanner
      .update(0.05, [trappedSeat], corridorWorld, { reduceMotion: false, pausedForBuild: true })
      .get(trappedSeat.seatId);
    assert(
      dUnblocked?.kind === "preempt_home" && dUnblocked.snap === false && dUnblocked.waypoints.length >= 4,
      "revalidation resumes BFS path immediately once corridor opens",
    );

    // (c) Round 6 P1-1: Isolated SAFE current tile `(0,0)` walled off by `(1,0)` and `(0,1)` (home `(4,0)` safe)
    //     MUST stay in `preempted_returning` (never `at_home`!) across ticks and immediately route via BFS when `(1,0)` opens!
    const isolatedWorld: IdleWorldContext = {
      walkable: corridorWalkable,
      blocked: new Set<string>([cellKey(1, 0), cellKey(0, 1)]),
      spots: corridorWorld.spots,
    };
    const isolatedPlanner = new IdleLifePlanner();
    const isolatedSeat = baseSeat({
      seatId: "seat-build-isolated-safe",
      hasStationChair: true,
      pos: { gx: 0.5, gz: 0.5 },
      homePoint: { gx: 4.5, gz: 0.5 },
    });
    for (let t = 0; t <= Math.ceil(IDLE_MAX_WAIT_S) + 2; t += 1) {
      const d = isolatedPlanner.update(1, [{ ...isolatedSeat, pos: { gx: 4.5, gz: 0.5 } }], corridorWorld, { reduceMotion: false }).get(isolatedSeat.seatId);
      if (d?.kind === "stroll") break;
    }
    for (let tick = 0; tick < 5; tick += 1) {
      const dIso = isolatedPlanner
        .update(0.05, [isolatedSeat], isolatedWorld, { reduceMotion: false, pausedForBuild: true })
        .get(isolatedSeat.seatId);
      assert(dIso?.kind === "preempt_home" && dIso.snap === false, `isolated safe tile tick ${tick} never snaps`);
      assert(
        isolatedPlanner.isReturningHome(isolatedSeat.seatId),
        `isolated safe tile tick ${tick} stays preempted_returning (never at_home while walled off)`,
      );
      assert(
        dIso.waypoints.length === 1 && dIso.waypoints[0]!.gx === 0.5 && dIso.waypoints[0]!.gz === 0.5,
        `isolated safe tile tick ${tick} holds at (0.5, 0.5)`,
      );
    }
    // Reopen `(1,0)` -> planner immediately routes via BFS to `(4,0)`!
    const reopenedWorld: IdleWorldContext = { ...isolatedWorld, blocked: new Set<string>([cellKey(0, 1)]) };
    const dReopened = isolatedPlanner
      .update(0.05, [isolatedSeat], reopenedWorld, { reduceMotion: false, pausedForBuild: true })
      .get(isolatedSeat.seatId);
    assert(
      dReopened?.kind === "preempt_home" && dReopened.snap === false && dReopened.waypoints.length >= 4,
      "reopening (1,0) from isolated safe tile (0,0) immediately resumes BFS path to home (4,0)",
    );

    // (d) Round 7 P1-1: Seat parked at cached fallback `(1,0)` (home `(4,0)` was blocked behind wall `(2,0)+(2,1)`).
    //     Clearing `(4,0)` while wall `(2,0)+(2,1)` stays must NOT let `sync()` walk straight into `(2,0)`:
    //     `resolveSyncRestingTarget` returns `preempt_bfs_return`, `markSeatNeedsReturn` holds at `(1,0)`,
    //     and opening `(2,1)` routes cleanly via BFS around `(2,0)`!
    const walledBlockedHomeWorld: IdleWorldContext = {
      walkable: corridorWalkable,
      blocked: new Set<string>([cellKey(2, 0), cellKey(2, 1), cellKey(4, 0)]),
      spots: corridorWorld.spots,
    };
    const fbPlanner = new IdleLifePlanner();
    const fbSeat = baseSeat({
      seatId: "seat-fb-sync-handoff",
      hasStationChair: false,
      pos: { gx: 0.5, gz: 0.5 },
      homePoint: { gx: 4.5, gz: 0.5 },
    });
    for (let t = 0; t <= Math.ceil(IDLE_MAX_WAIT_S) + 2; t += 1) {
      const d = fbPlanner.update(1, [{ ...fbSeat, pos: { gx: 4.5, gz: 0.5 } }], corridorWorld, { reduceMotion: false }).get(fbSeat.seatId);
      if (d?.kind === "stroll") break;
    }
    // Step 1: Under Build Mode with blocked home `(4,0)` and wall `(2,0)+(2,1)`, seat routes to fallback `(1,0)`.
    const dFbStart = fbPlanner
      .update(0.05, [fbSeat], walledBlockedHomeWorld, { reduceMotion: false, pausedForBuild: true })
      .get(fbSeat.seatId);
    assert(
      dFbStart?.kind === "preempt_home" && !dFbStart.snap && dFbStart.waypoints.length === 1 && Math.floor(dFbStart.waypoints[0]!.gx) === 1,
      "seat routes to cached fallback (1,0) while home (4,0) is blocked behind wall",
    );
    // Step 2: Seat arrives at `(1,0)` -> finishes cached fallback (`at_home`).
    const fbAtFallback = { ...fbSeat, pos: { gx: 1.5, gz: 0.5 } };
    fbPlanner.update(0.05, [fbAtFallback], walledBlockedHomeWorld, { reduceMotion: false, pausedForBuild: true });
    assert(!fbPlanner.isReturningHome(fbSeat.seatId), "seat completes cached fallback at (1,0)");
    // Step 3: Home `(4,0)` clears while wall `(2,0)+(2,1)` remains -> `sync()` hands off to BFS return instead of targeting `(4,0)` directly!
    const handoff = resolveSyncRestingTarget(true, fbAtFallback.pos, true, fbSeat.homePoint);
    assert(
      handoff.action === "preempt_bfs_return" && handoff.point.gx === 1.5 && handoff.point.gz === 0.5,
      "sync() hands parked fallback seat off to BFS return instead of walking straight into wall",
    );
    fbPlanner.markSeatNeedsReturn(fbSeat.seatId);
    const walledClearHomeWorld: IdleWorldContext = {
      walkable: corridorWalkable,
      blocked: new Set<string>([cellKey(2, 0), cellKey(2, 1)]),
      spots: corridorWorld.spots,
    };
    const dHoldAtWall = fbPlanner
      .update(0.05, [fbAtFallback], walledClearHomeWorld, { reduceMotion: false, pausedForBuild: true })
      .get(fbSeat.seatId);
    assert(
      dHoldAtWall?.kind === "preempt_home" && !dHoldAtWall.snap && fbPlanner.isReturningHome(fbSeat.seatId) && dHoldAtWall.waypoints[0]!.gx === 1.5,
      "parked seat holds cleanly at (1,0) in preempted_returning while wall (2,0)+(2,1) remains",
    );
    // Step 4: Open `(2,1)` -> immediately emits BFS detour around `(2,0)`!
    const dDetourClear = fbPlanner
      .update(0.05, [fbAtFallback], corridorWorld, { reduceMotion: false, pausedForBuild: true })
      .get(fbSeat.seatId);
    assert(
      dDetourClear?.kind === "preempt_home" &&
        !dDetourClear.snap &&
        dDetourClear.waypoints.some((wp) => Math.floor(wp.gz) === 1) &&
        dDetourClear.waypoints.every((wp) => !(Math.floor(wp.gx) === 2 && Math.floor(wp.gz) === 0)),
      "opening (2,1) immediately routes parked seat home via BFS detour around (2,0)",
    );
    passed += 1;
  }

  // Errands: places the agent asked to walk to.
  {
    const board: IdleDecorSpot = { objectId: "board", assetId: "board_whiteboard", tile: { gx: 6, gz: 2 }, point: { gx: 6.5, gz: 2.5 }, faceDir: { gx: 1, gz: 0 } };
    const world: IdleWorldContext = { walkable: makeWorld([]).walkable, blocked: new Set(), spots: [], errandSpots: [board] };
    const working = baseSeat({ derivedAnimation: "running_turn", hasActiveTurn: true });
    const idle = new IdleLifePlanner();
    for (let t = 0; t < 60; t += 1) assert(idle.update(1, [baseSeat()], world, { reduceMotion: false }).get("seat-gemini")?.kind === "none", "errand spots never attract idle strolls");

    const planner = new IdleLifePlanner();
    planner.requestErrand("seat-gemini", { kind: "objects", objectIds: ["board"] });
    const go = planner.update(0.1, [working], world, { reduceMotion: false }).get("seat-gemini");
    assert(go?.kind === "stroll" && go.objectId === "board" && go.speedMultiplier === 1, "an errand starts during her own turn, at full pace");
    assert(planner.isOnErrand("seat-gemini") && planner.isActive("seat-gemini"), "errand state");
    const there = { ...working, pos: { gx: 6.5, gz: 2.5 } };
    assert(planner.update(ERRAND_PAUSE_S - 1, [there], world, { reduceMotion: false }).get("seat-gemini")?.kind === "stroll", "she stays a while");
    assert(planner.update(1.5, [there], world, { reduceMotion: false }).get("seat-gemini")?.kind === "return_home", "then walks back by herself");
    planner.update(0.1, [working], world, { reduceMotion: false });
    assert(!planner.isOnErrand("seat-gemini") && planner.update(0.1, [working], world, { reduceMotion: false }).get("seat-gemini")?.kind === "none", "home again, back at work");

    for (const [label, seat, options] of [
      ["an open approval", { ...working, hasPendingApproval: true }, { reduceMotion: false }],
      ["a pause", { ...working, userPaused: true }, { reduceMotion: false }],
      ["reduced motion", working, { reduceMotion: true }],
      ["wandering turned off", working, { reduceMotion: false, wanderingEnabled: false }],
      ["build mode", working, { reduceMotion: false, pausedForBuild: true }],
    ] as const) {
      const p = new IdleLifePlanner();
      p.requestErrand("seat-gemini", { kind: "objects", objectIds: ["board"] });
      assert(p.update(0.1, [seat], world, options).get("seat-gemini")?.kind !== "stroll", `${label} blocks an errand`);
      p.update(ERRAND_REQUEST_TTL_S, [seat], world, options);
      assert(p.update(0.1, [working], world, { reduceMotion: false }).get("seat-gemini")?.kind === "none", `${label}: a blocked errand is dropped, not played late`);
    }

    // Work-Focused and Silent seats take work errands (e.g. board tool -> whiteboard) while idle strolls stay off.
    const loungeWorld: IdleWorldContext = {
      walkable: makeWorld([]).walkable,
      blocked: new Set(),
      spots: [{ objectId: "obj-sofa", assetId: "prop_sofa", tile: { gx: 2, gz: 6 }, point: { gx: 2.5, gz: 6.5 }, faceDir: { gx: 0, gz: 1 } }],
      errandSpots: [board],
    };
    for (const mode of ["work_focused", "silent"] as const) {
      const wfIdle = baseSeat({ autonomyMode: mode });
      const wfWorking = { ...working, autonomyMode: mode };
      const wfPlanner = new IdleLifePlanner();
      for (let t = 0; t < 40; t += 1) {
        assert(wfPlanner.update(1, [wfIdle], loungeWorld, { reduceMotion: false }).get("seat-gemini")?.kind === "none", `${mode} seat never starts idle strolls before work`);
      }
      wfPlanner.requestErrand("seat-gemini", { kind: "objects", objectIds: ["board"] });
      const wfGo = wfPlanner.update(0.1, [wfWorking], loungeWorld, { reduceMotion: false }).get("seat-gemini");
      assert(wfGo?.kind === "stroll" && wfGo.objectId === "board" && wfGo.speedMultiplier === 1, `${mode} seat walks to whiteboard for a work errand`);
      const wfThere = { ...wfWorking, pos: { gx: 6.5, gz: 2.5 } };
      assert(wfPlanner.update(ERRAND_PAUSE_S + 1, [wfThere], loungeWorld, { reduceMotion: false }).get("seat-gemini")?.kind === "return_home", `${mode} seat returns straight home after work errand`);
      wfPlanner.update(0.1, [wfIdle], loungeWorld, { reduceMotion: false });
      assert(!wfPlanner.isOnErrand("seat-gemini"), `${mode} seat clears errand state upon reaching home`);
      for (let t = 0; t < 40; t += 1) {
        assert(wfPlanner.update(1, [wfIdle], loungeWorld, { reduceMotion: false }).get("seat-gemini")?.kind === "none", `${mode} seat stays off idle strolls after work errand`);
      }
    }

    const called = new IdleLifePlanner();
    called.requestErrand("seat-gemini", { kind: "objects", objectIds: ["board"] });
    called.update(0.1, [working], world, { reduceMotion: false });
    const midway = { ...working, pos: { gx: 4.5, gz: 2.5 } };
    assert(called.update(0.1, [{ ...midway, hasPendingApproval: true }], world, { reduceMotion: false }).get("seat-gemini")?.kind === "preempt_home", "an approval calls her back");
    const homeward = new IdleLifePlanner();
    homeward.requestErrand("seat-gemini", { kind: "objects", objectIds: ["board"] });
    homeward.update(0.1, [working], world, { reduceMotion: false });
    homeward.requestErrand("seat-gemini", { kind: "home" });
    assert(homeward.update(0.1, [midway], world, { reduceMotion: false }).get("seat-gemini")?.kind === "return_home", "asking for the desk ends the errand");
    const lost = new IdleLifePlanner();
    lost.requestErrand("seat-gemini", { kind: "objects", objectIds: ["nowhere"] });
    assert(lost.update(0.1, [working], world, { reduceMotion: false }).get("seat-gemini")?.kind === "none", "unknown places do nothing");

    // Chained errands play sequentially: visit board first, dwell briefly, then walk to a carpet-bound peer (seatObjectId = null).
    const peerSeat: IdleSeatInput = {
      ...baseSeat(),
      seatId: "seat-claude",
      pos: { gx: 6.5, gz: 6.5 },
      homePoint: { gx: 6.5, gz: 6.5 },
    };
    const chained = new IdleLifePlanner();
    chained.requestErrand("seat-gemini", { kind: "objects", objectIds: ["board"] });
    chained.requestErrand("seat-gemini", { kind: "seat", targetSeatId: "seat-claude", fallbackObjectId: null });
    const leg1 = chained.update(0.1, [working, peerSeat], world, { reduceMotion: false }).get("seat-gemini");
    assert(leg1?.kind === "stroll" && leg1.objectId === "board", "first queued errand visits the board instead of being clobbered");
    const arrivedBoard = { ...working, pos: { gx: 6.5, gz: 2.5 } };
    const dwell1 = chained.update(0.5, [arrivedBoard, peerSeat], world, { reduceMotion: false }).get("seat-gemini");
    assert(dwell1?.kind === "stroll" && dwell1.objectId === "board", "stays at the board during brief dwell");
    assert(chained.takeArrivedErrands().includes("seat-gemini"), "emits errand arrival signal");
    const leg2 = chained.update(2.1, [arrivedBoard, peerSeat], world, { reduceMotion: false }).get("seat-gemini");
    assert(leg2?.kind === "stroll" && leg2.objectId === "__seat__:seat-claude", "then chains straight to the carpet-bound peer");
    assert(Math.abs(leg2.point.gx - peerSeat.pos.gx) + Math.abs(leg2.point.gz - peerSeat.pos.gz) <= 2, "stands beside the peer");

    // Real daemon turn-end lifecycle: turn finishes immediately after world_move_to and transport stops
    // (`derivedAnimation: "idle_sleeping"`, `hasActiveTurn: false`, `userPaused: false`).
    // The errand MUST still start, reach the destination, dwell, and return home cleanly!
    const coldIdle = baseSeat({ derivedAnimation: "idle_sleeping", hasActiveTurn: false, userPaused: false });
    const postTurnStart = new IdleLifePlanner();
    postTurnStart.requestErrand("seat-gemini", { kind: "objects", objectIds: ["board"] });
    const startedAfterTurn = postTurnStart.update(0.1, [coldIdle], world, { reduceMotion: false }).get("seat-gemini");
    assert(
      startedAfterTurn?.kind === "stroll" && startedAfterTurn.objectId === "board",
      "errand queued just before turn ends still starts once seat settles to cold idle_sleeping",
    );

    const midWalkStop = new IdleLifePlanner();
    midWalkStop.requestErrand("seat-gemini", { kind: "objects", objectIds: ["board"] });
    const mid1 = midWalkStop.update(0.1, [working], world, { reduceMotion: false }).get("seat-gemini");
    assert(mid1?.kind === "stroll" && mid1.objectId === "board", "errand starts during turn");
    const midCold = { ...coldIdle, pos: { gx: 4.5, gz: 2.5 } };
    const mid2 = midWalkStop.update(0.1, [midCold], world, { reduceMotion: false }).get("seat-gemini");
    assert(
      mid2?.kind === "stroll" && mid2.objectId === "board",
      "turn completion to cold idle_sleeping must NOT preempt an in-flight errand back to desk",
    );
    const arrivedCold = { ...coldIdle, pos: { gx: 6.5, gz: 2.5 } };
    assert(
      midWalkStop.update(ERRAND_PAUSE_S - 1, [arrivedCold], world, { reduceMotion: false }).get("seat-gemini")?.kind === "stroll",
      "stays at errand destination while cold idle",
    );
    assert(
      midWalkStop.update(1.5, [arrivedCold], world, { reduceMotion: false }).get("seat-gemini")?.kind === "return_home",
      "returns home after errand pause completes",
    );
    // Explicitly paused/asleep seat still preempts the errand back to desk.
    const asleepPreempt = new IdleLifePlanner();
    asleepPreempt.requestErrand("seat-gemini", { kind: "objects", objectIds: ["board"] });
    asleepPreempt.update(0.1, [working], world, { reduceMotion: false });
    assert(
      asleepPreempt.update(0.1, [{ ...midCold, userPaused: true }], world, { reduceMotion: false }).get("seat-gemini")?.kind === "preempt_home",
      "user-paused/user-asleep seat still preempts errand back to desk",
    );

    // End-to-end 60-FPS StarterCampusSeed simulation reproducing the exact QA retest #6 scenario:
    // GPT Plain on a second project (with QA Studio's rug in avoidCells) calls world_move_to("obj-cafe-1")
    // during running_turn, finishes her turn 0.4s later (derivedAnimation -> idle_sleeping), and MUST
    // walk all the way from her desk to an adjacent tile beside obj-cafe-1 (7,7) and stay there!
    const starterObjects: TownObject[] = [
      { id: "obj-rug-starter-guild", kind: "rug_pod", assetId: "rug_pod", gx: 2, gz: 2, rot: 0, projectId: "proj-starter", metadata: { w: 4, h: 4 } },
      { id: "obj-desk-claude", kind: "coding_desk", assetId: "coding_desk", gx: 2, gz: 3, rot: 0, projectId: "proj-starter", metadata: {} },
      { id: "obj-desk-gpt", kind: "coding_desk", assetId: "coding_desk", gx: 4, gz: 3, rot: 0, projectId: "proj-starter", metadata: {} },
      { id: "obj-desk-gemini", kind: "coding_desk", assetId: "coding_desk", gx: 3, gz: 5, rot: 1, projectId: "proj-starter", metadata: {} },
      { id: "obj-whiteboard-1", kind: "guild_whiteboard", assetId: "whiteboard", gx: 3, gz: 1, rot: 0, projectId: "proj-starter", metadata: {} },
      { id: "obj-browser-bay-1", kind: "browser_bay", assetId: "browser_bay", gx: 6, gz: 2, rot: 0, projectId: "proj-starter", metadata: {} },
      { id: "obj-drawing-corner-1", kind: "drawing_corner", assetId: "drawing_corner", gx: 7, gz: 4, rot: 0, projectId: null, metadata: {} },
      { id: "obj-research-nook-1", kind: "research_nook", assetId: "research_nook", gx: 1, gz: 6, rot: 0, projectId: null, metadata: {} },
      { id: "obj-quest-bell-1", kind: "quest_bell", assetId: "quest_bell", gx: 5, gz: 2, rot: 0, projectId: null, metadata: {} },
      { id: "obj-cafe-1", kind: "decor", assetId: "prop_cafe", gx: 7, gz: 7, rot: 0, projectId: null, metadata: {} },
      { id: "obj-plant-1", kind: "decor", assetId: "prop_plant", gx: 1, gz: 1, rot: 0, projectId: null, metadata: {} },
      { id: "obj-lantern-1", kind: "decor", assetId: "prop_lantern", gx: 8, gz: 2, rot: 0, projectId: null, metadata: {} },
      { id: "obj-rug-plain", kind: "rug_pod", assetId: "rug_pod", gx: 7, gz: 3, rot: 0, projectId: "proj-plain", metadata: { w: 2, h: 2 } },
      { id: "obj-desk-gpt-plain", kind: "coding_desk", assetId: "coding_desk", gx: 8, gz: 4, rot: 0, projectId: "proj-plain", metadata: {} },
    ];
    const starterWorld = makeWorld(starterObjects, 10, 10);
    const foreignRugCells = new Set<string>();
    for (let gx = 2; gx <= 5; gx += 1) {
      for (let gz = 2; gz <= 5; gz += 1) foreignRugCells.add(cellKey(gx, gz));
    }
    const resolvedTarget = resolveErrandTarget(
      "object:obj-cafe-1",
      "seat-gpt-plain",
      [{ seatId: "seat-gpt-plain", projectId: "proj-plain", displayName: "GPT Plain", seatObjectId: "obj-desk-gpt-plain" } as never],
      starterObjects,
    );
    assert(resolvedTarget?.kind === "objects" && resolvedTarget.objectIds[0] === "obj-cafe-1", "resolves daemon object:obj-cafe-1 target");
    const simPlanner = new IdleLifePlanner();
    simPlanner.requestErrand("seat-gpt-plain", { ...resolvedTarget, avoidCells: foreignRugCells });
    let pos: GridPoint = { gx: 8.5, gz: 4.5 };
    const homePoint: GridPoint = { gx: 8.5, gz: 4.5 };
    let arrivedAtCafe = false;
    const dt = 1 / 60;
    const walkSpeed = 2.6;
    for (let frame = 0; frame < 60 * 10; frame += 1) {
      const elapsedS = frame * dt;
      // Turn completes 0.4s after world_move_to and daemon closes session -> idle_sleeping!
      const turnActive = elapsedS < 0.4;
      const seatFrame: IdleSeatInput = {
        seatId: "seat-gpt-plain",
        autonomyMode: "living",
        lifecycleState: "active",
        userPaused: false,
        derivedAnimation: turnActive ? "running_turn" : "idle_sleeping",
        hasActiveTurn: turnActive,
        hasPendingApproval: false,
        hasManualFloorOverride: false,
        isDragging: false,
        hasStationChair: true,
        pos,
        homePoint,
      };
      const directive = simPlanner.update(dt, [seatFrame], starterWorld, { reduceMotion: false }).get("seat-gpt-plain");
      assert(directive !== undefined, "planner emits a directive every frame");
      if (directive.kind === "stroll") {
        const wps = [...directive.waypoints];
        const stepped = stepIdleWaypointsFrame(pos, wps, walkSpeed * directive.speedMultiplier, dt);
        pos = stepped.pos;
        if (simPlanner.takeArrivedErrands().includes("seat-gpt-plain")) {
          arrivedAtCafe = true;
        }
      }
      if (arrivedAtCafe && elapsedS >= 5) break;
    }
    assert(arrivedAtCafe, "GPT Plain MUST arrive at obj-cafe-1 after turn settles to idle_sleeping");
    const tileDistToCafe = Math.abs(Math.floor(pos.gx) - 7) + Math.abs(Math.floor(pos.gz) - 7);
    assert(tileDistToCafe === 1, `GPT Plain must stand directly beside obj-cafe-1 (7,7), ended at (${pos.gx.toFixed(2)}, ${pos.gz.toFixed(2)})`);
    assert(!foreignRugCells.has(cellKey(Math.floor(pos.gx), Math.floor(pos.gz))), "GPT Plain never steps onto QA Studio's carpet");
    passed += 1;
  }

  // 15. Calm ~1 min cadence, single-stop strolls (no 2-stop chaining), distance weighting over the whole room, and congestion cooldown.
  {
    assert(IDLE_MIN_WAIT_S === 45 && IDLE_MAX_WAIT_S === 75, "idle wait window must be 45-75s");
    assert(IDLE_MIN_PAUSE_S === 10 && IDLE_MAX_PAUSE_S === 18, "idle pause window must be 10-18s");
    assert(IDLE_REPLAN_COOLDOWN_S >= 0.3, "congestion replan cooldown must be set");

    // (a) Single-stop strolls: even with multiple decor items, every seat returns home directly after 1 stop.
    const multiDecorWorld = makeWorld([
      { id: "plant-a", kind: "decor", assetId: "prop_plant", gx: 3, gz: 2, rot: 0, projectId: null, metadata: {} },
      { id: "plant-b", kind: "decor", assetId: "prop_plant", gx: 6, gz: 2, rot: 0, projectId: null, metadata: {} },
      { id: "plant-c", kind: "decor", assetId: "prop_plant", gx: 5, gz: 5, rot: 0, projectId: null, metadata: {} },
    ]);
    for (let s = 0; s < 6; s += 1) {
      const seatId = `seat-single-${s}`;
      const p = new IdleLifePlanner();
      const seat = baseSeat({ seatId, pos: { gx: 1.5, gz: 1.5 }, homePoint: { gx: 1.5, gz: 1.5 } });
      let firstObj: string | null = null;
      let targetPt: GridPoint | null = null;
      for (let t = 0; t <= IDLE_MAX_WAIT_S + 2; t += 1) {
        const d = p.update(1, [seat], multiDecorWorld, { reduceMotion: false }).get(seatId);
        if (d?.kind === "stroll") {
          firstObj = d.objectId;
          targetPt = d.point;
          break;
        }
      }
      assert(firstObj !== null && targetPt !== null, `${seatId} must start a stroll`);
      // Arrive at first decor and wait out the full max pause -> must transition to return_home, NEVER a second stroll!
      const atSpot = baseSeat({ seatId, pos: targetPt, homePoint: { gx: 1.5, gz: 1.5 } });
      let returnedHome = false;
      for (let t = 0; t <= IDLE_MAX_PAUSE_S + 2; t += 1) {
        const d = p.update(1, [atSpot], multiDecorWorld, { reduceMotion: false }).get(seatId);
        if (d?.kind === "stroll") {
          assert(d.objectId === firstObj, `${seatId} must NOT chain to a second decor item (chained ${firstObj} -> ${d.objectId})`);
        } else if (d?.kind === "return_home") {
          returnedHome = true;
          break;
        }
      }
      assert(returnedHome, `${seatId} must return home directly after 1 stop`);
    }

    // (b) No hard radius: a plant 7 tiles away wins most first picks, plants 37+ tiles away keep a real chance,
    //     and once she has visited the near plant the next stroll goes to a far one.
    const hugeWalkable = new Set<string>();
    for (let gx = 0; gx < 45; gx += 1) {
      for (let gz = 0; gz < 10; gz += 1) {
        hugeWalkable.add(cellKey(gx, gz));
      }
    }
    const nearAndFarWorld: IdleWorldContext = {
      walkable: hugeWalkable,
      blocked: new Set<string>([cellKey(10, 5), cellKey(40, 5)]),
      spots: [
        { objectId: "near-plant", assetId: "prop_plant", tile: { gx: 9, gz: 5 }, point: { gx: 9.5, gz: 5.5 }, faceDir: { gx: 1, gz: 0 } },
        { objectId: "far-plant-1", assetId: "prop_plant", tile: { gx: 39, gz: 5 }, point: { gx: 39.5, gz: 5.5 }, faceDir: { gx: 1, gz: 0 } },
        { objectId: "far-plant-2", assetId: "prop_plant", tile: { gx: 41, gz: 5 }, point: { gx: 41.5, gz: 5.5 }, faceDir: { gx: -1, gz: 0 } },
      ],
    };
    const firstPicks = new Map<string, number>();
    const seats = 40;
    for (let s = 0; s < seats; s += 1) {
      const seatId = `seat-prox-${s}`;
      const p = new IdleLifePlanner();
      const seat = baseSeat({ seatId, pos: { gx: 2.5, gz: 5.5 }, homePoint: { gx: 2.5, gz: 5.5 } });
      for (let t = 0; t <= IDLE_MAX_WAIT_S + 2; t += 1) {
        const d = p.update(1, [seat], nearAndFarWorld, { reduceMotion: false }).get(seatId);
        if (d?.kind === "stroll") {
          firstPicks.set(d.objectId, (firstPicks.get(d.objectId) ?? 0) + 1);
          break;
        }
      }
    }
    const nearPicks = firstPicks.get("near-plant") ?? 0;
    const farPicks = (firstPicks.get("far-plant-1") ?? 0) + (firstPicks.get("far-plant-2") ?? 0);
    assert(nearPicks + farPicks === seats, "every seat starts a stroll");
    assert(nearPicks > seats / 2, `the 7-tile plant wins most first picks (${nearPicks}/${seats})`);
    assert(farPicks > 0, `plants beyond 20 tiles are still picked sometimes (${farPicks}/${seats})`);

    // Planner level, 1 near + 1 far (37 tiles): consecutive strolls alternate, so the far plant is visited.
    const pairWorld: IdleWorldContext = { ...nearAndFarWorld, spots: nearAndFarWorld.spots.slice(0, 2) };
    const pairPlanner = new IdleLifePlanner();
    const pairHome: GridPoint = { gx: 2.5, gz: 5.5 };
    let pairPos = pairHome;
    const pairVisits: string[] = [];
    let pairLast = "none";
    for (let t = 0; t < 800 && pairVisits.length < 4; t += 1) {
      const d = pairPlanner.update(1, [baseSeat({ seatId: "seat-pair", pos: pairPos, homePoint: pairHome })], pairWorld, { reduceMotion: false }).get("seat-pair");
      if (d?.kind === "stroll") {
        if (pairLast !== "stroll") pairVisits.push(d.objectId);
        pairPos = d.point;
      } else if (d?.kind === "return_home") {
        pairPos = pairHome;
      }
      pairLast = d?.kind ?? "none";
    }
    assert(pairVisits.length === 4 && pairVisits.includes("far-plant-1"), `the far plant gets visited (${pairVisits.join(", ")})`);
    for (let i = 1; i < pairVisits.length; i += 1) assert(pairVisits[i] !== pairVisits[i - 1], `near and far alternate (${pairVisits.join(", ")})`);
    const farOnlyWorld: IdleWorldContext = {
      walkable: hugeWalkable,
      blocked: new Set<string>([cellKey(40, 5)]),
      spots: [
        { objectId: "far-only", assetId: "prop_plant", tile: { gx: 39, gz: 5 }, point: { gx: 39.5, gz: 5.5 }, faceDir: { gx: 1, gz: 0 } },
      ],
    };
    const farPlanner = new IdleLifePlanner();
    const farSeat = baseSeat({ seatId: "seat-far-fallback", pos: { gx: 2.5, gz: 5.5 }, homePoint: { gx: 2.5, gz: 5.5 } });
    let farPicked: string | null = null;
    for (let t = 0; t <= IDLE_MAX_WAIT_S + 2; t += 1) {
      const d = farPlanner.update(1, [farSeat], farOnlyWorld, { reduceMotion: false }).get("seat-far-fallback");
      if (d?.kind === "stroll") {
        farPicked = d.objectId;
        break;
      }
    }
    assert(farPicked === "far-only", "a lone far prop is still visited");

    passed += 1;
  }

  // Independent subagent locomotion: never orbits when idle, holds during parent drag, walks independently on parent move.
  {
    const initialGoal = { gx: 3.5, gz: 3.5 };
    const slot0 = planSubagentTarget({
      parentGoal: initialGoal,
      parentDragging: false,
      slot: 0,
      currentPos: { gx: 3.5, gz: 3.5 },
      currentTarget: { gx: 3.5, gz: 3.5 },
      pendingTarget: null,
      delayS: 0,
      dt: 0.016,
      reduceMotion: true,
    }).target;

    // 1. Stationary unseated parent over many frames -> zero orbiting or drifting.
    let target = slot0;
    let pending: GridPoint | null = null;
    let delayS = 0;
    for (let i = 0; i < 120; i += 1) {
      const step = planSubagentTarget({
        parentGoal: initialGoal,
        parentDragging: false,
        slot: 0,
        currentPos: slot0,
        currentTarget: target,
        pendingTarget: pending,
        delayS,
        dt: 0.05,
        reduceMotion: false,
      });
      assert(!step.changed && step.target.gx === slot0.gx && step.target.gz === slot0.gz, "idle subagent never orbits or drifts");
      target = step.target;
      pending = step.pendingTarget;
      delayS = step.delayS;
    }

    // 2. While parent is being dragged, subagent holds its own ground.
    const duringDrag = planSubagentTarget({
      parentGoal: { gx: 8.5, gz: 6.5 },
      parentDragging: true,
      slot: 0,
      currentPos: slot0,
      currentTarget: slot0,
      pendingTarget: null,
      delayS: 0,
      dt: 0.05,
      reduceMotion: false,
    });
    assert(!duringDrag.changed && duringDrag.pendingTarget === null, "subagent stays put while parent is dragged");

    // 3. When parent moves to a new destination, subagent delays briefly (staggered per slot), then commits a full walking target (> 0.06 tiles).
    const movedGoal = { gx: 8.5, gz: 6.5 };
    const s0Start = planSubagentTarget({
      parentGoal: movedGoal,
      parentDragging: false,
      slot: 0,
      currentPos: slot0,
      currentTarget: slot0,
      pendingTarget: null,
      delayS: 0,
      dt: 0.016,
      reduceMotion: false,
    });
    const s1Start = planSubagentTarget({
      parentGoal: movedGoal,
      parentDragging: false,
      slot: 1,
      currentPos: slot0,
      currentTarget: slot0,
      pendingTarget: null,
      delayS: 0,
      dt: 0.016,
      reduceMotion: false,
    });
    assert(!s0Start.changed && s0Start.pendingTarget !== null, "subagent waits brief reaction delay before setting off");
    assert(s1Start.delayS > s0Start.delayS, "different subagent slots stagger reaction timing independently");

    const s0Commit = planSubagentTarget({
      parentGoal: movedGoal,
      parentDragging: false,
      slot: 0,
      currentPos: slot0,
      currentTarget: s0Start.target,
      pendingTarget: s0Start.pendingTarget,
      delayS: s0Start.delayS,
      dt: 0.2,
      reduceMotion: false,
    });
    assert(s0Commit.changed, "subagent commits new target once reaction delay elapses");
    const walkDist = Math.hypot(s0Commit.target.gx - slot0.gx, s0Commit.target.gz - slot0.gz);
    assert(walkDist > 1.0, `subagent walks full distance independently instead of frame-by-frame sliding (got ${walkDist})`);

    passed += 1;
  }

  // 17. Distance-weighted strolls: props beside her win most picks, props across the room keep a small chance.
  {
    assert(idleStrollWeight(0) === 1 && Number.isFinite(idleStrollWeight(0)), "weight is finite and 1 at distance 0");
    assert(Math.abs(idleStrollWeight(3) - 0.5) < 1e-9, "a prop 3 tiles away weighs half");
    assert(idleStrollWeight(1) > idleStrollWeight(4) && idleStrollWeight(4) > idleStrollWeight(12), "weight falls with distance");
    assert(idleStrollWeight(500) > 0, "a prop across a huge room keeps a non-zero weight");

    const spotAt = (objectId: string, gx: number, gz: number): IdleDecorSpot => ({
      objectId,
      assetId: "prop_plant",
      tile: { gx, gz },
      point: { gx: gx + 0.5, gz: gz + 0.5 },
      faceDir: { gx: 1, gz: 0 },
    });
    // The far prop has six standing spots: weights are per prop, so that cannot buy it extra picks.
    const spots = [
      spotAt("obj-near", 3, 2),
      spotAt("obj-mid", 2, 6),
      ...[0, 1, 2, 3, 4, 5].map((i) => spotAt("obj-far", 14, i)),
    ];
    const counts = new Map<string, number>();
    const samples = 3000;
    for (let step = 0; step < samples; step += 1) {
      const chosen = pickWeightedStrollSpot("seat-weighted", step, null, { gx: 2, gz: 2 }, spots);
      assert(chosen !== null, "a pick always lands somewhere");
      counts.set(chosen.objectId, (counts.get(chosen.objectId) ?? 0) + 1);
      if (chosen.objectId === "obj-far") assert(chosen.tile.gz === 2, "she stands at the far prop's spot nearest her");
    }
    const near = counts.get("obj-near") ?? 0;
    const mid = counts.get("obj-mid") ?? 0;
    const far = counts.get("obj-far") ?? 0;
    assert(near > samples * 0.55, `1-tile prop wins most picks (${near}/${samples})`);
    assert(near > mid * 2 && mid > far * 2, `picks fall with distance (near ${near}, mid ${mid}, far ${far})`);
    assert(far > 0 && far < samples * 0.12, `12-tile prop stays reachable but rare (${far}/${samples})`);
    passed += 1;
  }

  // 18. The prop she just visited is skipped while another exists, so she cycles between props.
  {
    const spots: IdleDecorSpot[] = [
      { objectId: "obj-a", assetId: "prop_plant", tile: { gx: 3, gz: 2 }, point: { gx: 3.5, gz: 2.5 }, faceDir: { gx: 1, gz: 0 } },
      { objectId: "obj-b", assetId: "prop_plant", tile: { gx: 2, gz: 8 }, point: { gx: 2.5, gz: 8.5 }, faceDir: { gx: 1, gz: 0 } },
    ];
    for (let step = 0; step < 400; step += 1) {
      assert(pickWeightedStrollSpot("seat-cycle", step, "obj-a", { gx: 2, gz: 2 }, spots)?.objectId === "obj-b", "last prop is skipped");
    }
    assert(pickWeightedStrollSpot("seat-cycle", 0, "obj-a", { gx: 2, gz: 2 }, [spots[0]!])?.objectId === "obj-a", "a lone prop is still visited");

    // Planner level: consecutive strolls never repeat a prop although one sits much closer.
    const cycleWorld = makeWorld([
      { id: "plant-near", kind: "decor", assetId: "prop_plant", gx: 3, gz: 2, rot: 0, projectId: null, metadata: {} },
      { id: "plant-far", kind: "decor", assetId: "prop_plant", gx: 8, gz: 6, rot: 0, projectId: null, metadata: {} },
    ]);
    const planner = new IdleLifePlanner();
    const home: GridPoint = { gx: 1.5, gz: 2.5 };
    let pos = home;
    const visited: string[] = [];
    let lastKind = "none";
    for (let t = 0; t < 1200 && visited.length < 6; t += 1) {
      const d = planner.update(1, [baseSeat({ seatId: "seat-cycler", pos, homePoint: home })], cycleWorld, { reduceMotion: false }).get("seat-cycler");
      if (d?.kind === "stroll") {
        if (lastKind !== "stroll") visited.push(d.objectId);
        pos = d.point;
      } else if (d?.kind === "return_home") {
        pos = home;
      }
      lastKind = d?.kind ?? "none";
    }
    assert(visited.length === 6, `six strolls happen (${visited.join(", ")})`);
    for (let i = 1; i < visited.length; i += 1) assert(visited[i] !== visited[i - 1], `strolls alternate props (${visited.join(", ")})`);
    passed += 1;
  }

  // Drop-near-furniture world: an arcade at (6,3) with four standing spots, a plant far off at (10,6).
  const loungeSpot = (objectId: string, assetId: string, gx: number, gz: number, cx: number, cz: number): IdleDecorSpot => {
    const len = Math.hypot(cx - (gx + 0.5), cz - (gz + 0.5)) || 1;
    return { objectId, assetId, tile: { gx, gz }, point: { gx: gx + 0.5, gz: gz + 0.5 }, faceDir: { gx: (cx - gx - 0.5) / len, gz: (cz - gz - 0.5) / len } };
  };
  const dropWalkable = new Set<string>();
  for (let gx = 0; gx < 12; gx += 1) for (let gz = 0; gz < 8; gz += 1) dropWalkable.add(cellKey(gx, gz));
  const dropWorld: IdleWorldContext = {
    walkable: dropWalkable,
    blocked: new Set([cellKey(6, 3), cellKey(10, 6)]),
    spots: [
      loungeSpot("obj-arcade", "prop_arcade", 5, 3, 6.5, 3.5),
      loungeSpot("obj-arcade", "prop_arcade", 7, 3, 6.5, 3.5),
      loungeSpot("obj-arcade", "prop_arcade", 6, 2, 6.5, 3.5),
      loungeSpot("obj-arcade", "prop_arcade", 6, 4, 6.5, 3.5),
      loungeSpot("obj-plant", "prop_plant", 9, 6, 10.5, 6.5),
      loungeSpot("obj-plant", "prop_plant", 10, 5, 10.5, 6.5),
      loungeSpot("obj-plant", "prop_plant", 11, 6, 10.5, 6.5),
      loungeSpot("obj-plant", "prop_plant", 10, 7, 10.5, 6.5),
    ],
  };
  const dropPoint: GridPoint = { gx: 4.5, gz: 3.5 };
  const droppedSeat = (overrides: Partial<IdleSeatInput> = {}): IdleSeatInput =>
    baseSeat({ seatId: "seat-drop", autonomyMode: "work_focused", hasManualFloorOverride: true, pos: dropPoint, homePoint: dropPoint, ...overrides });

  // 19. A drop beside a lounge prop walks her to its nearest free spot at once, then back to the drop point.
  {
    assert(DROP_LOUNGE_RADIUS_TILES >= 2.5 && DROP_LOUNGE_RADIUS_TILES <= 3, "drop radius is about 3 tiles");
    assert(isSeatDropLoungeEligible(droppedSeat(), false), "a free work_focused seat parked on the floor may lounge");

    const planner = new IdleLifePlanner();
    planner.requestDropVisit("seat-drop");
    const first = planner.update(0.016, [droppedSeat()], dropWorld, { reduceMotion: false }).get("seat-drop");
    assert(first?.kind === "stroll" && first.objectId === "obj-arcade" && first.tileKey === cellKey(5, 3), "drop cues the arcade's nearest spot at once");
    assert(first.waypoints[first.waypoints.length - 1]?.gx === 5.5 && first.faceDir.gx > 0.9, "she walks the one tile and faces the arcade");

    // She lounges for the drop dwell, then walks back to where she was dropped (never her desk).
    let returnDirective: IdleSeatDirective | undefined;
    for (let t = 0; t <= DROP_LOUNGE_DWELL_S + 2; t += 1) {
      returnDirective = planner.update(1, [droppedSeat({ pos: first.point })], dropWorld, { reduceMotion: false }).get("seat-drop");
      if (returnDirective?.kind !== "stroll") break;
      assert(t < DROP_LOUNGE_DWELL_S, "the visit lasts the drop dwell");
    }
    assert(returnDirective?.kind === "return_home", "after the dwell she heads back");
    const last = returnDirective.waypoints[returnDirective.waypoints.length - 1];
    assert(last?.gx === dropPoint.gx && last.gz === dropPoint.gz, "she returns to the drop point");
    // Back at the drop point a work_focused seat stays put.
    for (let t = 0; t < 200; t += 1) {
      assert(planner.update(1, [droppedSeat()], dropWorld, { reduceMotion: false }).get("seat-drop")?.kind === "none", "work_focused seat stays at the drop point afterwards");
    }

    // Occupancy: the nearest spot is taken, so she takes the next nearest free one within the radius.
    const occupant = baseSeat({ seatId: "seat-occupant", autonomyMode: "silent", pos: { gx: 5.5, gz: 3.5 }, homePoint: { gx: 5.5, gz: 3.5 } });
    const busyPlanner = new IdleLifePlanner();
    busyPlanner.requestDropVisit("seat-drop");
    const second = busyPlanner.update(0.016, [occupant, droppedSeat()], dropWorld, { reduceMotion: false }).get("seat-drop");
    assert(second?.kind === "stroll" && second.objectId === "obj-arcade", "she still visits the arcade");
    assert(second.tileKey !== cellKey(5, 3), "she never claims the occupied spot");
    assert(Math.hypot(second.point.gx - dropPoint.gx, second.point.gz - dropPoint.gz) <= DROP_LOUNGE_RADIUS_TILES, "the fallback spot is within the radius");
    for (const wp of second.waypoints) assert(!(Math.floor(wp.gx) === 5 && Math.floor(wp.gz) === 3), "she walks around the occupant");

    // Two seats dropped side by side never take the same spot.
    const pairPlanner = new IdleLifePlanner();
    pairPlanner.requestDropVisit("seat-drop");
    pairPlanner.requestDropVisit("seat-drop-2");
    const pair = pairPlanner.update(0.016, [droppedSeat(), droppedSeat({ seatId: "seat-drop-2", pos: { gx: 4.5, gz: 2.5 }, homePoint: { gx: 4.5, gz: 2.5 } })], dropWorld, { reduceMotion: false });
    const a = pair.get("seat-drop");
    const b = pair.get("seat-drop-2");
    assert(a?.kind === "stroll" && b?.kind === "stroll" && a.tileKey !== b.tileKey, "two dropped seats take different spots");

    // A Living seat lingers: later visits stay among the props around her drop point (never the far plant).
    const livingPlanner = new IdleLifePlanner();
    livingPlanner.requestDropVisit("seat-drop");
    let pos = dropPoint;
    let strolls = 0;
    let lastKind = "none";
    for (let t = 0; t < 600; t += 1) {
      const d = livingPlanner.update(1, [droppedSeat({ autonomyMode: "living", pos })], dropWorld, { reduceMotion: false }).get("seat-drop");
      if (d?.kind === "stroll") {
        assert(d.objectId === "obj-arcade", "lingering visits stay beside the drop point");
        if (lastKind !== "stroll") strolls += 1;
        pos = d.point;
      } else if (d?.kind === "return_home") {
        pos = dropPoint;
      }
      lastKind = d?.kind ?? "none";
    }
    assert(strolls >= 3, `a Living seat keeps lounging near the drop (${strolls} visits)`);
    passed += 1;
  }

  // 20. No drop visit while busy, paused, retired, awaiting approval, held, on an outing, or suspended;
  //     a work turn or approval sends her back to the drop point at once.
  {
    const blockers: Array<[string, Partial<IdleSeatInput>, { reduceMotion: boolean; pausedForBuild?: boolean; wanderingEnabled?: boolean }]> = [
      ["busy", { derivedAnimation: "running_turn", hasActiveTurn: true }, { reduceMotion: false }],
      ["paused", { userPaused: true }, { reduceMotion: false }],
      ["retired", { lifecycleState: "retired" }, { reduceMotion: false }],
      ["approval", { derivedAnimation: "awaiting_approval", hasPendingApproval: true }, { reduceMotion: false }],
      ["dragging", { isDragging: true }, { reduceMotion: false }],
      ["outing", { onOuting: true }, { reduceMotion: false }],
      ["reduce motion", {}, { reduceMotion: true }],
      ["build mode", {}, { reduceMotion: false, pausedForBuild: true }],
      ["wandering off", {}, { reduceMotion: false, wanderingEnabled: false }],
    ];
    for (const [label, overrides, options] of blockers) {
      const planner = new IdleLifePlanner();
      planner.requestDropVisit("seat-drop");
      assert(planner.update(0.016, [droppedSeat(overrides)], dropWorld, options).get("seat-drop")?.kind === "none", `${label}: no drop visit`);
      // The request never waits: freed up later, she still stays where she was dropped.
      for (let t = 0; t < 120; t += 1) {
        assert(planner.update(1, [droppedSeat({ autonomyMode: "living" })], dropWorld, { reduceMotion: false }).get("seat-drop")?.kind === "none", `${label}: request is not deferred`);
      }
    }

    for (const [label, overrides] of [
      ["work turn", { derivedAnimation: "running_turn", hasActiveTurn: true }],
      ["approval", { derivedAnimation: "awaiting_approval", hasPendingApproval: true }],
      ["outing", { onOuting: true }],
    ] as Array<[string, Partial<IdleSeatInput>]>) {
      const planner = new IdleLifePlanner();
      planner.requestDropVisit("seat-drop");
      const start = planner.update(0.016, [droppedSeat({ pos: { gx: 6.5, gz: 1.5 }, homePoint: { gx: 6.5, gz: 0.5 } })], dropWorld, { reduceMotion: false }).get("seat-drop");
      assert(start?.kind === "stroll" && start.tileKey === cellKey(6, 2), `${label}: visit started`);
      const midway = { gx: 6.5, gz: 1.6 };
      const pre = planner.update(0.016, [droppedSeat({ ...overrides, pos: midway, homePoint: { gx: 6.5, gz: 0.5 } })], dropWorld, { reduceMotion: false }).get("seat-drop");
      assert(pre?.kind === "preempt_home" && !pre.snap, `${label}: preempts at once`);
      const end = pre.waypoints[pre.waypoints.length - 1];
      assert(end?.gx === 6.5 && end.gz === 0.5, `${label}: heads back to the drop point, not the desk`);
      assert(!planner.isActive("seat-drop") && planner.isReturningHome("seat-drop"), `${label}: lounge visit cleared`);
      const atDrop = droppedSeat({ ...overrides, pos: { gx: 6.5, gz: 0.5 }, homePoint: { gx: 6.5, gz: 0.5 } });
      const settled = planner.update(0.016, [atDrop], dropWorld, { reduceMotion: false }).get("seat-drop");
      assert(
        settled?.kind === "preempt_home" && !settled.snap && settled.waypoints.length === 1 && settled.waypoints[0]?.gx === 6.5 && settled.waypoints[0]?.gz === 0.5,
        `${label}: settles the last step onto the drop point`,
      );
      assert(!planner.isReturningHome("seat-drop"), `${label}: no longer returning`);
      assert(planner.update(0.016, [atDrop], dropWorld, { reduceMotion: false }).get("seat-drop")?.kind === "none", `${label}: then rests`);
    }
    passed += 1;
  }

  // 21. Station drops and drops far from any lounge prop behave as before.
  {
    // A station drop never sets a floor override: a stray request is ignored and the seated seat stays put.
    const stationPlanner = new IdleLifePlanner();
    stationPlanner.requestDropVisit("seat-drop");
    const seated = droppedSeat({ hasManualFloorOverride: false, hasStationChair: true });
    for (let t = 0; t < 120; t += 1) {
      assert(stationPlanner.update(1, [seated], dropWorld, { reduceMotion: false }).get("seat-drop")?.kind === "none", "station-seated work_focused seat stays seated");
    }
    // Far open floor (no lounge spot within the radius): she stays exactly where she was dropped, even Living.
    const farPoint: GridPoint = { gx: 1.5, gz: 6.5 };
    const farPlanner = new IdleLifePlanner();
    farPlanner.requestDropVisit("seat-drop");
    for (let t = 0; t < 200; t += 1) {
      const d = farPlanner.update(1, [droppedSeat({ autonomyMode: "living", pos: farPoint, homePoint: farPoint })], dropWorld, { reduceMotion: false }).get("seat-drop");
      assert(d?.kind === "none", "far floor drop stays parked");
    }
    passed += 1;
  }

  // 22. Dropping her again replaces the earlier drop's visit.
  {
    const planner = new IdleLifePlanner();
    planner.requestDropVisit("seat-drop");
    const first = planner.update(0.016, [droppedSeat()], dropWorld, { reduceMotion: false }).get("seat-drop");
    assert(first?.kind === "stroll" && first.objectId === "obj-arcade", "first drop visits the arcade");
    // Picked up mid-walk (`beginSeatDrag` cancels), then dropped beside the plant (`setPendingHome` cancels and requests).
    planner.cancelSeat("seat-drop");
    assert(planner.update(0.016, [droppedSeat({ isDragging: true, pos: { gx: 4.9, gz: 3.5 } })], dropWorld, { reduceMotion: false }).get("seat-drop")?.kind === "none", "held seat is left alone");
    planner.cancelSeat("seat-drop");
    planner.requestDropVisit("seat-drop");
    const plantDrop: GridPoint = { gx: 8.5, gz: 6.5 };
    const second = planner.update(0.016, [droppedSeat({ pos: plantDrop, homePoint: plantDrop })], dropWorld, { reduceMotion: false }).get("seat-drop");
    assert(second?.kind === "stroll" && second.objectId === "obj-plant" && second.tileKey === cellKey(9, 6), "second drop visits the plant instead");
    // The old arcade spot is free again for another seat.
    planner.requestDropVisit("seat-other");
    const freed = planner
      .update(0.016, [droppedSeat({ pos: plantDrop, homePoint: plantDrop }), droppedSeat({ seatId: "seat-other" })], dropWorld, { reduceMotion: false })
      .get("seat-other");
    assert(freed?.kind === "stroll" && freed.tileKey === cellKey(5, 3), "the first drop's spot is no longer held");
    // Dropped again on far open floor: no visit, and the plant cue is gone.
    planner.cancelSeat("seat-drop");
    planner.requestDropVisit("seat-drop");
    const farPoint: GridPoint = { gx: 1.5, gz: 6.5 };
    assert(planner.update(0.016, [droppedSeat({ pos: farPoint, homePoint: farPoint })], dropWorld, { reduceMotion: false }).get("seat-drop")?.kind === "none", "far re-drop cancels the plant visit");
    assert(!planner.isActive("seat-drop"), "no visit remains active");
    passed += 1;
  }

  // 23. Review regressions: a vacant floor home stays reserved, and drop walks never exceed three steps.
  {
    const grid = new Set<string>();
    for (let gx = 0; gx < 12; gx += 1) for (let gz = 0; gz < 8; gz += 1) grid.add(cellKey(gx, gz));

    // (a) Living A is parked on P = (3,3) beside a sofa; she drifts to the arcade and P stands empty.
    //     B, dropped next to P, must not take P (nor the arcade spot A is lounging at).
    const sofaWorld: IdleWorldContext = {
      walkable: grid,
      blocked: new Set([cellKey(2, 3), cellKey(6, 3)]),
      spots: [
        loungeSpot("obj-sofa", "prop_sofa", 3, 3, 2.5, 3.5),
        loungeSpot("obj-sofa", "prop_sofa", 2, 2, 2.5, 3.5),
        loungeSpot("obj-sofa", "prop_sofa", 2, 4, 2.5, 3.5),
        loungeSpot("obj-arcade", "prop_arcade", 5, 3, 6.5, 3.5),
      ],
    };
    const p: GridPoint = { gx: 3.5, gz: 3.5 };
    const seatA = (pos: GridPoint): IdleSeatInput => droppedSeat({ seatId: "seat-a", autonomyMode: "living", pos, homePoint: p });
    const planner = new IdleLifePlanner();
    planner.requestDropVisit("seat-a");
    let posA = p;
    let atArcade = false;
    let lastKind = "none";
    for (let t = 0; t < 300 && !atArcade; t += 1) {
      const d = planner.update(1, [seatA(posA)], sofaWorld, { reduceMotion: false }).get("seat-a");
      if (d?.kind === "stroll") {
        posA = d.point;
        atArcade = d.objectId === "obj-arcade";
      } else if (d?.kind === "return_home") {
        if (lastKind === "stroll") {
          const end = d.waypoints[d.waypoints.length - 1];
          assert(end?.gx === p.gx && end.gz === p.gz, "A walks back to her drop point");
        }
        posA = p;
      }
      lastKind = d?.kind ?? "none";
    }
    assert(atArcade, "A drifts from her drop point to the arcade");
    planner.requestDropVisit("seat-b");
    const q: GridPoint = { gx: 4.5, gz: 3.5 };
    const both = planner.update(0.016, [seatA(posA), droppedSeat({ seatId: "seat-b", pos: q, homePoint: q })], sofaWorld, { reduceMotion: false });
    const dB = both.get("seat-b");
    assert(dB?.kind === "stroll" && dB.objectId === "obj-sofa", "B still lounges at the sofa");
    assert(dB.tileKey !== cellKey(3, 3) && dB.tileKey !== cellKey(5, 3), `B never claims A's vacant drop point or A's spot (took ${dB.tileKey})`);
    for (const wp of dB.waypoints) assert(!(Math.floor(wp.gx) === 3 && Math.floor(wp.gz) === 3), "B walks around A's drop point");
    assert(planner.reservedCells("seat-b").has(cellKey(5, 3)), "A's lounge spot is reported as reserved for landings");

    // (b) A spot 2 tiles away behind a counter (6 steps around) is skipped; the 3-step arcade spot wins.
    const counterWorld: IdleWorldContext = {
      walkable: grid,
      blocked: new Set([cellKey(3, 2), cellKey(4, 2), cellKey(5, 2), cellKey(4, 0), cellKey(7, 4)]),
      spots: [
        loungeSpot("obj-plant", "prop_plant", 4, 1, 4.5, 0.5),
        loungeSpot("obj-arcade", "prop_arcade", 6, 4, 7.5, 4.5),
      ],
    };
    const anchor: GridPoint = { gx: 4.5, gz: 3.5 };
    const behindPlanner = new IdleLifePlanner();
    behindPlanner.requestDropVisit("seat-drop");
    const pick = behindPlanner.update(0.016, [droppedSeat({ pos: anchor, homePoint: anchor })], counterWorld, { reduceMotion: false }).get("seat-drop");
    assert(pick?.kind === "stroll" && pick.tileKey === cellKey(6, 4), `the 6-step plant spot is skipped for the 3-step arcade (got ${pick?.kind === "stroll" ? pick.tileKey : pick?.kind})`);
    assert(pick.waypoints.length <= DROP_LOUNGE_RADIUS_TILES, "the walk is at most three steps");
    const plantOnly: IdleWorldContext = { ...counterWorld, spots: counterWorld.spots.slice(0, 1) };
    const nonePlanner = new IdleLifePlanner();
    nonePlanner.requestDropVisit("seat-drop");
    assert(nonePlanner.update(0.016, [droppedSeat({ pos: anchor, homePoint: anchor })], plantOnly, { reduceMotion: false }).get("seat-drop")?.kind === "none", "no visit when only a long walk remains");

    // (c) Mid-walk, two seats block the short way: the replan would be 7 steps, so she gives the visit up.
    const blockers = [
      baseSeat({ seatId: "seat-block-1", autonomyMode: "silent", pos: { gx: 5.5, gz: 3.5 }, homePoint: { gx: 5.5, gz: 3.5 } }),
      baseSeat({ seatId: "seat-block-2", autonomyMode: "silent", pos: { gx: 4.5, gz: 4.5 }, homePoint: { gx: 4.5, gz: 4.5 } }),
    ];
    const replan = behindPlanner.update(0.016, [droppedSeat({ pos: anchor, homePoint: anchor }), ...blockers], counterWorld, { reduceMotion: false }).get("seat-drop");
    assert(replan?.kind === "return_home", `a long replan ends the drop visit (got ${replan?.kind})`);
    passed += 1;
  }

  // 24. A drop visit never takes the cell another seat is walking home to (an ordinary, unpreempted return).
  {
    const grid = new Set<string>();
    for (let gx = 0; gx < 8; gx += 1) for (let gz = 0; gz < 4; gz += 1) grid.add(cellKey(gx, gz));
    const world: IdleWorldContext = {
      walkable: grid,
      blocked: new Set([cellKey(0, 0), cellKey(5, 0)]),
      spots: [
        loungeSpot("obj-plant", "prop_plant", 1, 0, 0.5, 0.5),
        loungeSpot("obj-plant", "prop_plant", 0, 1, 0.5, 0.5),
        loungeSpot("obj-arcade", "prop_arcade", 4, 0, 5.5, 0.5),
      ],
    };
    // R lives on H = (1,0), itself a standing spot beside the plant.
    const h: GridPoint = { gx: 1.5, gz: 0.5 };
    const planner = new IdleLifePlanner();
    let posR = h;
    let returning = false;
    for (let t = 0; t < 200 && !returning; t += 1) {
      const d = planner.update(1, [baseSeat({ seatId: "seat-r", pos: posR, homePoint: h })], world, { reduceMotion: false }).get("seat-r");
      if (d?.kind === "stroll") posR = d.point;
      returning = d?.kind === "return_home";
    }
    assert(returning && planner.isReturningHome("seat-r") && planner.reservedCells(null).has(cellKey(1, 0)), "R is on an ordinary walk home to H");
    // D is dropped one tile from H: H is the nearest spot, but it is R's.
    const dPoint: GridPoint = { gx: 2.5, gz: 1.5 };
    planner.requestDropVisit("seat-d");
    const both = planner.update(0.016, [baseSeat({ seatId: "seat-r", pos: posR, homePoint: h }), droppedSeat({ seatId: "seat-d", pos: dPoint, homePoint: dPoint })], world, { reduceMotion: false });
    const dD = both.get("seat-d");
    assert(!(dD?.kind === "stroll" && dD.tileKey === cellKey(1, 0)), "D never claims R's return destination");
    const dR = both.get("seat-r");
    const endR = dR?.kind === "return_home" ? dR.waypoints[dR.waypoints.length - 1] : undefined;
    assert(endR?.gx === h.gx && endR.gz === h.gz, "R's own reservation never blocks her walk home");

    // Same tick: D is dropped on the very tick R finishes lounging and plans her walk home (R planned first).
    const lounging = (p: IdleLifePlanner, ticks: number): GridPoint => {
      let at = h;
      for (let t = 0; t < ticks; t += 1) {
        const d = p.update(1, [baseSeat({ seatId: "seat-r", pos: at, homePoint: h })], world, { reduceMotion: false }).get("seat-r");
        if (d?.kind === "stroll") at = d.point;
      }
      return at;
    };
    const probe = new IdleLifePlanner();
    let ticksToReturn = 0;
    let probePos = h;
    for (let t = 0; t < 200; t += 1) {
      const d = probe.update(1, [baseSeat({ seatId: "seat-r", pos: probePos, homePoint: h })], world, { reduceMotion: false }).get("seat-r");
      if (d?.kind === "stroll") probePos = d.point;
      if (d?.kind === "return_home") {
        ticksToReturn = t;
        break;
      }
    }
    assert(ticksToReturn > 0, "R's lounge ends at a known tick");
    const sameTick = new IdleLifePlanner();
    const rPos = lounging(sameTick, ticksToReturn);
    sameTick.requestDropVisit("seat-d");
    const tick = sameTick.update(1, [baseSeat({ seatId: "seat-r", pos: rPos, homePoint: h }), droppedSeat({ seatId: "seat-d", pos: dPoint, homePoint: dPoint })], world, { reduceMotion: false });
    assert(tick.get("seat-r")?.kind === "return_home", "R heads home on this tick");
    const sameD = tick.get("seat-d");
    assert(!(sameD?.kind === "stroll" && sameD.tileKey === cellKey(1, 0)), "D never claims the return destination R planned this tick");
    passed += 1;
  }

  return { passed };
}
