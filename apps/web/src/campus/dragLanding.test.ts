/**
 * Unit tests for the drop-landing policy:
 * - Default (`walkOnDrop === false`, always enforced in production): both open-floor and compatible
 *   station drops land directly at the destination with `mode === "direct"` (zero walk animation),
 *   while invalid/cancelled drops put the character back where it was picked up, without walking.
 * - Dev-only toggle (`walkOnDrop === true`): drops emit `mode === "walk"` so the character keeps
 *   their pre-drag position and walks across the 3D room to the drop target.
 */
import { characterDragSeatId, landedDropTarget, nearestFreeFloorPoint, planDragLanding, resolveDropTarget, type LandingContext } from "./dragLanding";
import type { SeatPlacement } from "./furnitureGeometry";
import type { GridPoint } from "./types";

function assert(condition: boolean, message: string): asserts condition {
  if (!condition) {
    throw new Error(`dragLanding test failed: ${message}`);
  }
}

const near = (a: number, b: number): boolean => Math.abs(a - b) < 1e-9;

const SEAT: SeatPlacement = {
  point: { gx: 3.26, gz: 2.62 },
  isBack: true,
  facing: -1,
  sitOffsetPx: { x: 0, y: -14 },
  seatedPose: true,
  crewOrigin: { gx: 3.26, gz: 2.62 },
  faceDir: { gx: -1, gz: 0 },
  workStyle: "typing",
  stationKind: "coding_desk",
};

const PRIOR_HOME: GridPoint = { gx: 4.5, gz: 1.5 };

function context(walkOnDrop: boolean, blocked: ReadonlySet<string> = new Set()): LandingContext {
  const tiles = Array.from({ length: 6 * 6 }, (_, i) => ({ gx: i % 6, gz: Math.floor(i / 6) }));
  const isFree = (gx: number, gz: number): boolean => gx >= 0 && gx < 6 && gz >= 0 && gz < 6 && !blocked.has(`${gx},${gz}`);
  return {
    seatOf: (objectId) => (objectId === "desk" ? SEAT : null),
    freeFloor: (point) => nearestFreeFloorPoint(point, tiles, isFree, { minGx: 0, minGz: 0, maxGx: 6, maxGz: 6 }),
    walkOnDrop,
    originPoint: PRIOR_HOME,
  };
}

export function runDragLandingTests(): { passed: number } {
  let passed = 0;
  const release = { gx: 1.3, gz: 4.7 };

  // 1. Default (`walkOnDrop = false`) on compatible station: lands directly at seat anchor (`moving = false`).
  const seated = planDragLanding({ kind: "station", objectId: "desk", compatible: true }, release, context(false));
  assert(seated.mode === "direct", "default station drop uses direct landing");
  assert(near(seated.point.gx, SEAT.point.gx) && near(seated.point.gz, SEAT.point.gz), "station drop lands on seat anchor");
  assert(seated.home?.kind === "station" && seated.home.home.objectId === "desk", "station drop adopts station as home");
  assert(near(seated.home.home.point.gx, seated.point.gx) && near(seated.home.home.point.gz, seated.point.gz), "pos matches target (zero walk)");
  passed += 1;

  // 2. Default (`walkOnDrop = false`) on walkable floor: lands directly where released and stays there (zero walk).
  const floor = planDragLanding({ kind: "floor", gx: 1, gz: 4 }, release, context(false));
  assert(floor.mode === "direct", "default floor drop uses direct landing");
  assert(near(floor.point.gx, release.gx) && near(floor.point.gz, release.gz), "floor drop lands at exact release point");
  assert(floor.home?.kind === "floor" && floor.home.home.placement === null, "floor drop keeps local floor home");
  assert(near(floor.home.home.point.gx, release.gx) && near(floor.home.home.point.gz, release.gz), "floor target equals drop point (zero walk)");
  passed += 1;

  // 3. Dev-only `walkOnDrop = true` on floor & station: emits walk mode so character walks from prior pos to drop target.
  const floorWalk = planDragLanding({ kind: "floor", gx: 1, gz: 4 }, release, context(true));
  assert(floorWalk.mode === "walk", "dev walkOnDrop floor drop uses walk mode");
  assert(floorWalk.home?.kind === "floor" && near(floorWalk.home.home.point.gx, release.gx), "dev floor walk targets release point");
  const stationWalk = planDragLanding({ kind: "station", objectId: "desk", compatible: true }, release, context(true));
  assert(stationWalk.mode === "walk", "dev walkOnDrop station drop uses walk mode");
  assert(stationWalk.home?.kind === "station" && near(stationWalk.home.home.point.gx, SEAT.point.gx), "dev station walk targets seat anchor");
  passed += 1;

  // 4. Incompatible station or off-slab/cancelled drop: restores prior home cleanly under direct mode, walks back under walk mode.
  const incompatibleDirect = planDragLanding({ kind: "station", objectId: "desk", compatible: false }, release, context(false));
  assert(incompatibleDirect.home === null && incompatibleDirect.mode === "direct", "incompatible station restores snapshot home directly");
  assert(near(incompatibleDirect.point.gx, PRIOR_HOME.gx) && near(incompatibleDirect.point.gz, PRIOR_HOME.gz), "direct restore targets prior home");
  const noneWalk = planDragLanding({ kind: "none" }, { gx: 7.4, gz: 2.2 }, context(true));
  assert(noneWalk.home === null && noneWalk.mode === "walk", "off-slab drop under walkOnDrop walks back home");
  assert(near(noneWalk.point.gx, 5.5) && near(noneWalk.point.gz, 2.5), "off-slab walk fallback clamps to nearest free tile");
  passed += 1;

  // 5. A release over a blocked tile lands on the nearest free floor tile instead of inside furniture.
  const blocked = context(false, new Set(["1,4"]));
  const nudged = planDragLanding({ kind: "floor", gx: 1, gz: 4 }, release, blocked);
  assert(nudged.mode === "direct" && nudged.home?.kind === "floor", "blocked floor drop still lands directly on nearest free tile");
  assert(!(Math.floor(nudged.point.gx) === 1 && Math.floor(nudged.point.gz) === 4), "never lands inside blocked furniture");
  assert(Math.hypot(nudged.point.gx - release.gx, nudged.point.gz - release.gz) < 1.2, "nudged landing stays next to release point");
  passed += 1;

  // 6. No free tile at all: clamps half a tile inside room bounds.
  const clamped = nearestFreeFloorPoint({ gx: -3, gz: 9 }, [], () => false, { minGx: 0, minGz: 0, maxGx: 6, maxGz: 6 });
  assert(near(clamped.gx, 0.5) && near(clamped.gz, 5.5), "no free floor clamps half a tile inside bounds");
  passed += 1;

  // 7. Production non-walk guarantee: cancelled/rejected cross-pod drops and out-of-bounds drops restore prior home directly (zero walk).
  const outOfBounds = planDragLanding({ kind: "none" }, { gx: 2.2, gz: 3.3 }, context(false));
  assert(outOfBounds.mode === "direct" && outOfBounds.home === null, "out-of-bounds drop in prod restores directly without walking");
  assert(near(outOfBounds.point.gx, PRIOR_HOME.gx) && near(outOfBounds.point.gz, PRIOR_HOME.gz), "prod rollback targets exact prior home");
  const crossPodRejected = planDragLanding({ kind: "station", objectId: "other-pod-desk", compatible: false }, { gx: 4.1, gz: 4.1 }, context(false));
  assert(crossPodRejected.mode === "direct" && crossPodRejected.home === null, "rejected cross-pod station preview stays direct in prod");
  assert(near(crossPodRejected.point.gx, PRIOR_HOME.gx) && near(crossPodRejected.point.gz, PRIOR_HOME.gz), "rejected cross-pod drop restores exact prior home");
  passed += 1;

  // 8. Held character drop targeting ignores tall furniture sprites behind the pointer and lands on open floor.
  const compat = new Map<string, boolean>([
    ["desk-claude", false],
    ["desk-free", true],
  ]);
  const openFloorUnderHeld = resolveDropTarget({
    held: true,
    landing: { gx: 4.2, gz: 6.4 },
    pointedObjectId: "desk-claude",
    belowObjectId: null,
    nearestCompatibleSeatId: null,
    nearestIncompatibleSeatId: null,
    compat,
    floorOpen: true,
    projectId: null,
  });
  assert(
    openFloorUnderHeld.kind === "floor" && openFloorUnderHeld.gx === 4 && openFloorUnderHeld.gz === 6,
    "held character landing on open floor must not be hijacked by an occupied desk behind the cursor",
  );
  // Direct footprint drop onto an occupied desk still reports that occupied station.
  const directOccupiedDrop = resolveDropTarget({
    held: true,
    landing: { gx: 2.5, gz: 3.5 },
    pointedObjectId: null,
    belowObjectId: "desk-claude",
    nearestCompatibleSeatId: null,
    nearestIncompatibleSeatId: "desk-claude",
    compat,
    floorOpen: false,
    projectId: "proj-1",
  });
  assert(
    directOccupiedDrop.kind === "station" && directOccupiedDrop.objectId === "desk-claude" && !directOccupiedDrop.compatible,
    "dropping directly onto an occupied station still surfaces the occupied target",
  );
  // Compatible seat snap wins over an adjacent incompatible seat.
  const compatibleWins = resolveDropTarget({
    held: true,
    landing: { gx: 3.1, gz: 3.1 },
    pointedObjectId: "desk-claude",
    belowObjectId: null,
    nearestCompatibleSeatId: "desk-free",
    nearestIncompatibleSeatId: "desk-claude",
    compat,
    floorOpen: true,
    projectId: "proj-1",
  });
  assert(
    compatibleWins.kind === "station" && compatibleWins.objectId === "desk-free" && compatibleWins.compatible,
    "compatible seat snap takes precedence over an adjacent occupied seat",
  );
  // Non-held fallback drag still honors pointer-ray station hit when pointer and ground coincide.
  const pointerStation = resolveDropTarget({
    held: false,
    landing: { gx: 2.5, gz: 3.5 },
    pointedObjectId: "desk-free",
    belowObjectId: null,
    nearestCompatibleSeatId: null,
    nearestIncompatibleSeatId: null,
    compat,
    floorOpen: true,
    projectId: "proj-1",
  });
  assert(
    pointerStation.kind === "station" && pointerStation.objectId === "desk-free" && pointerStation.compatible,
    "non-held drag resolves station under pointer ray",
  );
  passed += 1;

  // Preview and release exclude the same seat's own cells: a dock card carries its seat like a campus pick-up.
  {
    const card = { seatId: "seat-dock", presetId: null, family: "claude", displayName: "Dock" };
    assert(characterDragSeatId({ kind: "campus", seatId: "seat-campus" }) === "seat-campus", "campus drag carries its seat");
    assert(characterDragSeatId({ kind: "dock", payload: card }) === "seat-dock", "dock drag carries the payload seat");
    assert(characterDragSeatId({ kind: "dock", payload: { ...card, seatId: null } }) === null, "a new-seat dock card carries none");
    assert(characterDragSeatId(null) === null, "no drag, no seat");
    passed += 1;
  }

  // The reported drop is where she landed: a floor drop shifted off an occupied tile reports that tile's carpet.
  {
    const projectAt = (point: GridPoint): string | null => (point.gx < 3 ? "proj-b" : null);
    const floorOn = (point: GridPoint) => ({ point, home: { home: { point, placement: null, objectId: null }, kind: "floor" as const }, mode: "direct" as const });
    const released = { kind: "floor" as const, gx: 2, gz: 1, projectId: "proj-b" };
    const shifted = landedDropTarget(released, floorOn({ gx: 3.5, gz: 1.5 }), projectAt);
    assert(shifted.kind === "floor" && shifted.gx === 3 && shifted.gz === 1 && shifted.projectId === null, "a shift off carpet B reports the bare floor it landed on");
    assert(landedDropTarget(released, floorOn({ gx: 2.4, gz: 1.6 }), projectAt) === released, "an unshifted drop is reported as released");
    const station = { kind: "station" as const, objectId: "desk-free", compatible: true };
    assert(landedDropTarget(station, floorOn({ gx: 3.5, gz: 1.5 }), projectAt) === station, "station drops are unchanged");
    assert(landedDropTarget(released, null, projectAt) === released, "no landing, no change");
    passed += 1;
  }

  return { passed };
}
