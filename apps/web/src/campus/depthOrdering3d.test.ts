/**
 * Unit tests for true 3D depth ordering in the 2.5D campus, run against all three theme packs'
 * `furniture.json` (Modern Studio, Sunlit Fantasy, Cyberpunk Loft).
 *
 * Every sprite (furniture strip, chair layer, character, subagent) is a vertical camera-facing
 * plane through one floor point; the tests place them exactly like the layers do
 * (`furnitureSpritePlanes`), then read the real orthographic camera depth of both surfaces at a pixel
 * they share, i.e. what the hardware depth buffer compares:
 * - seated stacking in all four sitter orientations: SE/SW `backrest < base < sitter < desk`, NW/NE
 *   `base < sitter < backrest`, clear of the sitter's whole micro-offset part stack,
 * - walkers clearly behind / in front of every station (including both strips of 2x1 desks),
 * - props and subagent mini-chibis at their true floor coordinates (no painter bias),
 * - multi-tile strips seamless and standing on their true footprint tiles,
 * - back walls tiling seamlessly on the real wall planes with crisp corners.
 */
import type { GridCoord, StationKind } from "@acr/shared-types";

import { BUNDLED_FURNITURE_BY_THEME } from "./assetPacks";
import { CameraController } from "./CameraController";
import { STATION_ITEM_BY_KIND } from "./constants";
import { crewSlotPoint, itemAnchorPoint } from "./furnitureGeometry";
import { cellKey, DEFAULT_ISO, gridToWorld } from "./IsoMath";
import { RIG_LAYER_STEP_UNITS } from "./RigAnimator";
import {
  computeArtScale,
  furnitureSpritePlanes,
  glowAnchorFor,
  pointInTile,
  SEAT_FACE_GAP_TILES,
  wallSpecFor,
  wallSpritesInSpan,
  type ArtRect,
  type SpritePlane,
} from "./spritePlanes";
import { WALL_STYLES, wallArtFor } from "./wallStyles";
import type { FurnitureItemSpec, FurnitureManifest, GridPoint } from "./types";
import {
  compareTransparentRenderItems,
  depthSum,
  depthSumRenderOrder,
  deterministicTieOffset,
  planePointAt,
  pxPerUnit,
  setTransparentSortKey,
  spriteRenderOrder,
  tieBreakGround,
  TRANSPARENT_BAND,
  viewRayShift,
  wallPointAt,
  type TransparentRenderItem,
} from "./world3d";
import { resolveAssetCandidates } from "./AssetPackLoader";
import { APPROVAL_SEAL_HALF_W_PX, APPROVAL_SEAL_HEIGHT_PX, resolveApprovalSealAnchor } from "./overlayProjection";
import { palettesEqual, resolveCampusPalette } from "./palette";
import { Object3D } from "three";

function assert(condition: boolean, message: string): asserts condition {
  if (!condition) {
    throw new Error(`depthOrdering3d test failed: ${message}`);
  }
}

const PACKS: ReadonlyArray<readonly [string, FurnitureManifest]> = [
  ["pack-modern", BUNDLED_FURNITURE_BY_THEME.modern],
  ["pack-fantasy", BUNDLED_FURNITURE_BY_THEME.fantasy],
  ["pack-cyberpunk", BUNDLED_FURNITURE_BY_THEME.cyberpunk],
];
const ROOM = { minGx: 0, minGz: 0, maxGx: 14, maxGz: 12 };
const AT = { gx: 6, gz: 5 };
/** Camera-depth-sum span of a character's whole `zOrder` part stack (10 layers max). */
const CHARACTER_STACK_S = RIG_LAYER_STEP_UNITS * 9 * Math.SQRT2;
/** Minimum depth-sum separation between surfaces that must never z-fight. */
const CLEARANCE = 0.05;
const proj = DEFAULT_ISO;

const KIND_BY_ITEM: Readonly<Record<string, StationKind>> = Object.fromEntries(
  Object.entries(STATION_ITEM_BY_KIND).map(([kind, item]) => [item, kind as StationKind]),
);

function kindOf(item: FurnitureItemSpec): StationKind {
  return KIND_BY_ITEM[item.id] ?? "decor";
}

function makeCamera(): CameraController {
  const camera = new CameraController();
  camera.setViewport(1440, 900);
  camera.setGridBounds(ROOM);
  camera.resetView(true);
  camera.update(1 / 60, true);
  return camera;
}

/** Iso world-px rect of a character standing (or sitting, `lift` px up) at a floor point. */
function characterRect(point: GridPoint, width: number, height: number, lift = 0): ArtRect {
  const base = gridToWorld(point.gx, point.gz, 0, proj);
  return { x: base.x - width / 2, y: base.y - height - lift, width, height: height + 4 };
}

function overlap(a: ArtRect, b: ArtRect): { x: number; y: number } | null {
  const x0 = Math.max(a.x, b.x);
  const x1 = Math.min(a.x + a.width, b.x + b.width);
  const y0 = Math.max(a.y, b.y);
  const y1 = Math.min(a.y + a.height, b.y + b.height);
  return x1 > x0 && y1 > y0 ? { x: (x0 + x1) / 2, y: (y0 + y1) / 2 } : null;
}

/** Real orthographic camera depth of the plane through `ground` at iso world pixel `(wx, wy)`. */
function depthAt(camera: CameraController, ground: GridPoint, wx: number, wy: number): number {
  const p = planePointAt(ground, wx, wy, proj);
  const projected = camera.project(p.x, p.y, p.z);
  assert(projected.inFront, `surface point (${p.x}, ${p.y}, ${p.z}) lies inside the camera depth range`);
  return projected.depth;
}

/** `near` occludes `far` at their shared pixel (or anywhere, when given a pixel inside `far`). */
function assertNearer(camera: CameraController, near: GridPoint, far: GridPoint, pixel: { x: number; y: number }, message: string): void {
  const dNear = depthAt(camera, near, pixel.x, pixel.y);
  const dFar = depthAt(camera, far, pixel.x, pixel.y);
  assert(dNear < dFar, `${message} (GPU depth ${dNear.toFixed(4)} < ${dFar.toFixed(4)})`);
}

function rectCenter(rect: ArtRect): { x: number; y: number } {
  return { x: rect.x + rect.width / 2, y: rect.y + rect.height / 2 };
}

function rotatedItems(furniture: FurnitureManifest): FurnitureItemSpec[] {
  return Object.values(furniture.items).filter((item) => item.rotations !== null);
}

export function runDepthOrdering3dTests(): { passed: number } {
  let passed = 0;
  const camera = makeCamera();
  let stackChecks = 0;
  let walkerOverlaps = 0;

  // 1. Seated character vs desk strips vs chair backrest in all 4 orientations, across all 3 packs.
  for (const [packId, furniture] of PACKS) {
    const artScale = computeArtScale(furniture);
    assert(Math.abs(artScale - 128 / 416) < 1e-12, `${packId}: art scale anchors on the 416 px floor tile`);
    for (const item of rotatedItems(furniture)) {
      for (const rot of [0, 1, 2, 3] as const) {
        const layout = furnitureSpritePlanes(item, { ...AT, rot, kind: kindOf(item) }, artScale, proj);
        const seat = layout.seat;
        if (!seat) continue;
        const label = `${packId} ${item.id} rot ${rot}`;
        const sitterS = depthSum(seat.point);
        const sitter = characterRect(seat.point, 56, 112, -seat.sitOffsetPx.y);
        const fronts = layout.planes.filter((p) => p.role === "front");
        assert(fronts.length > 0, `${label}: has front strips`);
        for (const strip of fronts) {
          const stripS = depthSum(strip.ground);
          if (seat.isBack) {
            assert(stripS < sitterS - CLEARANCE, `${label}: back-3/4 sitter sorts in front of desk strip (${sitterS.toFixed(3)} > ${stripS.toFixed(3)})`);
            assertNearer(camera, seat.point, strip.ground, overlap(sitter, strip.rect) ?? rectCenter(strip.rect), `${label}: sitter occludes desk strip`);
          } else {
            assert(stripS > sitterS + CHARACTER_STACK_S + CLEARANCE, `${label}: desk strip sorts in front of front-3/4 sitter`);
            assertNearer(camera, strip.ground, seat.point, overlap(sitter, strip.rect) ?? rectCenter(strip.rect), `${label}: desk strip occludes sitter`);
          }
          // The literal tile-sum rule for strips whose footprint tile does not hold the seat.
          if (strip.tile && !pointInTile(seat.point, strip.tile)) {
            const tileS = strip.tile.gx + strip.tile.gz + 1;
            assert(seat.isBack ? sitterS > tileS : sitterS < tileS, `${label}: seat depth sum vs strip tile (${sitterS} vs ${tileS})`);
          }
          stackChecks += 1;
        }
        if (!seat.seatedPose) continue;
        // Placement rotates the desk. The sitter faces its opposite compass direction.
        const sitterRot = (rot + 2) % 4;
        const facingAway = sitterRot === 2 || sitterRot === 3;
        const backrest = layout.planes.find((p) => p.role === "chairBackrest");
        const seatBase = layout.planes.find((p) => p.role === "chairSeatBase");
        assert(backrest !== undefined && seatBase !== undefined && backrest.file !== seatBase.file, `${label}: separate chair layers`);
        assert(backrest.rect.x === seatBase.rect.x && backrest.rect.y === seatBase.rect.y
          && backrest.rect.width === seatBase.rect.width && backrest.rect.height === seatBase.rect.height,
        `${label}: chair layers share one pixel-aligned rectangle`);
        assert(seat.isBack === facingAway, `${label}: seat view matches facing rotation ${sitterRot}`);
        assert(depthSum(seatBase.ground) < sitterS - CLEARANCE, `${label}: seat and wheels sit behind the character`);
        assertNearer(camera, seat.point, seatBase.ground, overlap(sitter, seatBase.rect) ?? rectCenter(seatBase.rect), `${label}: sitter occludes the chair base`);
        const backrestS = depthSum(backrest.ground);
        const pixel = overlap(sitter, backrest.rect) ?? rectCenter(backrest.rect);
        if (facingAway) {
          assert(backrestS > sitterS + CHARACTER_STACK_S + CLEARANCE, `${label}: backrest occludes the whole sitter stack`);
          assertNearer(camera, backrest.ground, seat.point, pixel, `${label}: backrest occludes the sitter`);
        } else {
          assert(backrestS < depthSum(seatBase.ground) && backrestS < sitterS - CLEARANCE, `${label}: backrest sits behind the base and sitter`);
          assertNearer(camera, seat.point, backrest.ground, pixel, `${label}: sitter occludes the backrest`);
        }
        stackChecks += 2;
      }
    }
  }
  assert(stackChecks > 100, `seated stacking checked broadly (${stackChecks})`);
  passed += 1;

  // 2. Walkers clearly behind / in front of every station (both strips of 2x1 desks), every rotation and pack.
  for (const [packId, furniture] of PACKS) {
    const artScale = computeArtScale(furniture);
    for (const item of rotatedItems(furniture)) {
      for (const rot of [0, 1, 2, 3] as const) {
        const layout = furnitureSpritePlanes(item, { ...AT, rot, kind: kindOf(item) }, artScale, proj);
        const label = `${packId} ${item.id} rot ${rot}`;
        const footprint = new Set(layout.cells.map((c) => cellKey(c.gx, c.gz)));
        const sums = layout.cells.map((c) => c.gx + c.gz + 1);
        const minS = Math.min(...sums);
        const maxS = Math.max(...sums);
        for (let dx = -3; dx <= 3; dx += 1) {
          for (let dz = -3; dz <= 3; dz += 1) {
            const cell: GridCoord = { gx: AT.gx + dx, gz: AT.gz + dz };
            if (footprint.has(cellKey(cell.gx, cell.gz))) continue;
            const walker = { gx: cell.gx + 0.5, gz: cell.gz + 0.5 };
            const walkerS = depthSum(walker);
            const inFront = walkerS >= maxS + 1;
            const behind = walkerS <= minS - 1;
            if (!inFront && !behind) continue;
            const walkerRect = characterRect(walker, 56, 112);
            for (const plane of layout.planes) {
              const planeS = depthSum(plane.ground);
              if (inFront) assert(walkerS > planeS + CHARACTER_STACK_S + CLEARANCE, `${label}: walker at (${cell.gx}, ${cell.gz}) sorts in front of the ${plane.role}`);
              else assert(walkerS + CHARACTER_STACK_S < planeS - CLEARANCE, `${label}: walker at (${cell.gx}, ${cell.gz}) sorts behind the ${plane.role}`);
              const pixel = overlap(walkerRect, plane.rect);
              if (!pixel) continue;
              walkerOverlaps += 1;
              if (inFront) assertNearer(camera, walker, plane.ground, pixel, `${label}: passing walker at (${cell.gx}, ${cell.gz}) occludes the ${plane.role}`);
              else assertNearer(camera, plane.ground, walker, pixel, `${label}: ${plane.role} occludes walker behind it at (${cell.gx}, ${cell.gz})`);
            }
          }
        }
      }
    }
  }
  assert(walkerOverlaps > 200, `walker occlusion checked at many shared pixels (${walkerOverlaps})`);
  passed += 1;

  // 3. Props and subagent mini-chibis sort strictly by their real floor coordinates.
  for (const [packId, furniture] of PACKS) {
    const artScale = computeArtScale(furniture);
    for (const id of ["prop_plant", "prop_cafe", "prop_lantern"]) {
      const item = furniture.items[id];
      assert(item !== undefined, `${packId}: ships ${id}`);
      const layout = furnitureSpritePlanes(item, { ...AT, rot: 1, kind: "decor" }, artScale, proj);
      const [prop] = layout.planes;
      assert(prop !== undefined && layout.planes.length === 1, `${packId} ${id}: one sprite plane`);
      const anchor = itemAnchorPoint(AT.gx, AT.gz);
      assert(Math.hypot(prop.ground.gx - anchor.gx, prop.ground.gz - anchor.gz) < 1e-12, `${packId} ${id}: prop stands on its tile centre`);
      const pixel = rectCenter(prop.rect);
      assertNearer(camera, { gx: anchor.gx + 0.5, gz: anchor.gz + 0.5 }, prop.ground, pixel, `${packId} ${id}: walker in front occludes the prop`);
      assertNearer(camera, prop.ground, { gx: anchor.gx - 0.5, gz: anchor.gz - 0.5 }, pixel, `${packId} ${id}: prop occludes walker behind`);
      if (id === "prop_lantern") {
        for (const rot of [0, 1, 2, 3] as const) {
          const turned = furnitureSpritePlanes(item, { ...AT, rot, kind: "decor" }, artScale, proj);
          const file = turned.planes[0]?.file ?? "";
          assert(glowAnchorFor(packId, file) !== null, `${packId} prop_lantern rot ${rot} (${file}) must emit a glow point`);
        }
      }
    }
    for (const item of rotatedItems(furniture)) {
      for (const rot of [0, 1, 2, 3] as const) {
        const layout = furnitureSpritePlanes(item, { ...AT, rot, kind: kindOf(item) }, artScale, proj);
        if (!layout.seat) continue;
        for (let slot = 0; slot < 6; slot += 1) {
          // Subagents stand at their exact crew point: no fake +0.25 painter bias.
          const crew = crewSlotPoint(layout.seat.crewOrigin, slot);
          const mini = characterRect(crew, 36, 72);
          for (const plane of layout.planes) {
            assert(depthSum(crew) > depthSum(plane.ground) + CLEARANCE, `${packId} ${item.id} rot ${rot}: crew slot ${slot} gathers in front of the ${plane.role}`);
            const pixel = overlap(mini, plane.rect);
            if (pixel) assertNearer(camera, crew, plane.ground, pixel, `${packId} ${item.id} rot ${rot}: mini-chibi ${slot} occludes the ${plane.role}`);
          }
        }
      }
    }
  }
  // Two characters passing each other swap order exactly where their floor sums cross.
  const lead = { gx: 5.5, gz: 5.5 };
  let prev = Infinity;
  for (const step of [4.8, 5.2, 5.5, 5.8, 6.2]) {
    const d = depthAt(camera, { gx: step, gz: step }, 0, 360);
    assert(d < prev, `walker depth decreases monotonically approaching the camera at (${step}, ${step})`);
    prev = d;
  }
  assertNearer(camera, lead, { gx: 5.4, gz: 5.4 }, { x: 0, y: 340 }, "a walker just behind the Lead is occluded by it");
  assertNearer(camera, { gx: 5.6, gz: 5.6 }, lead, { x: 0, y: 340 }, "a walker just in front of the Lead occludes it");
  passed += 1;

  // 4. Multi-tile strips: seamless, on their true footprint tiles, honouring pivot / offset / flipX.
  for (const [packId, furniture] of PACKS) {
    const artScale = computeArtScale(furniture);
    for (const item of rotatedItems(furniture)) {
      for (const rot of [0, 1, 2, 3] as const) {
        const layout = furnitureSpritePlanes(item, { ...AT, rot, kind: kindOf(item) }, artScale, proj);
        const spec = item.rotations?.[rot === 0 ? "0" : rot === 1 ? "1" : rot === 2 ? "2" : "3"];
        assert(spec !== undefined, `${packId} ${item.id}: authors rotation ${rot}`);
        const label = `${packId} ${item.id} rot ${rot}`;
        const fronts: SpritePlane[] = layout.planes.filter((p) => p.role === "front").sort((a, b) => a.rect.x - b.rect.x);
        assert(fronts.length === spec.frontLayer.verticalStrips.length, `${label}: one sprite per vertical strip`);
        assert(layout.art.mirror === (spec.flipX ? -1 : 1), `${label}: flipX mirrors the art`);
        if (spec.backLayer) {
          const chair = layout.planes.filter((p) => p.role !== "front");
          const expected = spec.dir === "SW" || spec.dir === "NE" ? -1 : 1;
          assert(chair.length > 0 && chair.every((p) => p.mirror === expected), `${label}: chair faces the desk independently of body mirroring`);
        }
        const anchor = gridToWorld(AT.gx + 0.5, AT.gz + 0.5, 0, proj);
        const layer = spec.frontLayer;
        const totalW = fronts.reduce((sum, p) => sum + p.rect.width, 0);
        assert(Math.abs(totalW - layer.width * artScale) < 1e-9, `${label}: strips span the whole art width`);
        const first = fronts[0];
        const last = fronts[fronts.length - 1];
        assert(first !== undefined && last !== undefined, `${label}: strips exist`);
        const expectedLeft = layout.art.mirror === 1 ? anchor.x + layer.offset.dx - layer.pivot.px * layer.width * artScale : anchor.x - layer.offset.dx - (1 - layer.pivot.px) * layer.width * artScale;
        assert(Math.abs(first.rect.x - expectedLeft) < 1e-9, `${label}: art honours pivot.px / offset.dx (mirror-aware)`);
        assert(Math.abs(first.rect.y - (anchor.y + layer.offset.dy - layer.pivot.py * layer.height * artScale)) < 1e-9, `${label}: art honours pivot.py / offset.dy`);
        for (let i = 1; i < fronts.length; i += 1) {
          const a = fronts[i - 1];
          const b = fronts[i];
          assert(a !== undefined && b !== undefined, `${label}: neighbours exist`);
          assert(Math.abs(a.rect.x + a.rect.width - b.rect.x) < 1e-9, `${label}: strips meet with zero seam`);
          assert(a.rect.y === b.rect.y && a.rect.height === b.rect.height, `${label}: strips share top and height`);
        }
        const footprint = new Set(layout.cells.map((c) => cellKey(c.gx, c.gz)));
        const seenStripTiles = new Set<string>();
        for (const strip of fronts) {
          assert(strip.tile !== null && footprint.has(cellKey(strip.tile.gx, strip.tile.gz)), `${label}: strip stands on its own footprint tile`);
          seenStripTiles.add(cellKey(strip.tile.gx, strip.tile.gz));
          const seat = layout.seat;
          if (seat && pointInTile(seat.point, strip.tile)) {
            const expected = depthSum(seat.point) + SEAT_FACE_GAP_TILES * (seat.faceDir.gx + seat.faceDir.gz);
            assert(Math.abs(depthSum(strip.ground) - expected) < 1e-9, `${label}: strip sharing the seat's tile stands ${SEAT_FACE_GAP_TILES} tiles along the sitter's facing`);
          } else {
            assert(Math.abs(strip.ground.gx - (strip.tile.gx + 0.5)) < 1e-12 && Math.abs(strip.ground.gz - (strip.tile.gz + 0.5)) < 1e-12, `${label}: strip stands at its true tile centre`);
          }
        }
        // Multi-tile NW (rot 2) & NE (rot 3) desks must keep strictly distinct strip tiles (never collapse onto anchor).
        if (fronts.length === layout.cells.length && fronts.length > 1) {
          assert(seenStripTiles.size === fronts.length, `${label}: multi-tile strips occupy ${fronts.length} distinct tiles (got ${seenStripTiles.size})`);
          const depths = fronts.map((s) => depthSum(s.ground));
          assert(Math.abs((depths[0] ?? 0) - (depths[1] ?? 0)) > 0.1, `${label}: multi-tile strips have strictly distinct 3D depth planes`);
        }
      }
    }
  }
  passed += 1;

  // 5. Back walls: every wall style tiles seamlessly on both real wall planes (mirrored when painted for
  // the other side) with crisp corners, and a mixed wall keeps one style per 2-tile slot.
  for (const [packId, furniture] of PACKS) {
    const corner = gridToWorld(ROOM.minGx, ROOM.minGz, 0, proj);
    for (const side of ["nw", "ne"] as const) {
      const spec = wallSpecFor(furniture.tiles, side);
      assert(spec !== null, `${packId}: ships ${side} wall art`);
      assert(spec.file === (side === "nw" ? "tiles/wall_window.webp" : "tiles/wall_wood.webp"), `${packId}: ${side} wall uses ${spec.file}`);
      const spanStart = side === "ne" ? ROOM.minGx : ROOM.minGz;
      const spanEnd = side === "ne" ? ROOM.maxGx : ROOM.maxGz;
      const mixed = wallSpritesInSpan((slot) => wallArtFor(furniture.tiles, WALL_STYLES[slot % WALL_STYLES.length] ?? "wall_window", side), side, ROOM, spanStart, spanEnd, proj);
      for (const sprite of mixed) {
        assert(sprite.file === `tiles/${WALL_STYLES[sprite.slot % WALL_STYLES.length]}.webp`, `${packId} ${side}: slot ${sprite.slot} keeps its own style`);
      }
      for (const style of WALL_STYLES) {
        const art = wallArtFor(furniture.tiles, style, side);
        assert(art !== null && art.spec.file === `tiles/${style}.webp`, `${packId}: ${style} art exists`);
        assert(art.mirror === (art.spec.side === side ? 1 : -1), `${packId} ${side}: ${style} mirrors only when painted for the other side`);
        const sprites = wallSpritesInSpan(() => art, side, ROOM, spanStart, spanEnd, proj).sort((a, b) => a.rect.x - b.rect.x);
        const far = side === "nw" ? gridToWorld(ROOM.minGx, ROOM.maxGz, 0, proj) : gridToWorld(ROOM.maxGx, ROOM.minGz, 0, proj);
        const x0 = Math.min(corner.x, far.x);
        const x1 = Math.max(corner.x, far.x);
        const firstWall = sprites[0];
        const lastWall = sprites[sprites.length - 1];
        assert(firstWall !== undefined && lastWall !== undefined, `${packId} ${side}: wall sprites exist`);
        assert(Math.abs(firstWall.rect.x - x0) < 1e-9 && Math.abs(lastWall.rect.x + lastWall.rect.width - x1) < 1e-9, `${packId} ${side}: wall covers the whole back edge up to the corner`);
        for (let i = 1; i < sprites.length; i += 1) {
          const a = sprites[i - 1];
          const b = sprites[i];
          assert(a !== undefined && b !== undefined, `${packId} ${side}: neighbours exist`);
          assert(Math.abs(a.rect.x + a.rect.width - b.rect.x) < 1e-9, `${packId} ${side}: wall strips tile with zero seam`);
        }
        for (const sprite of sprites) {
          const tl = wallPointAt(side, sprite.edge, sprite.rect.x, sprite.rect.y, proj);
          const br = wallPointAt(side, sprite.edge, sprite.rect.x + sprite.rect.width, sprite.rect.y + sprite.rect.height, proj);
          for (const p of [tl, br]) {
            assert(side === "nw" ? Math.abs(p.x - ROOM.minGx) < 1e-12 : Math.abs(p.z - ROOM.minGz) < 1e-12, `${packId} ${side}: wall quad lies on the real wall plane`);
          }
          const a = camera.project(tl.x, tl.y, tl.z);
          const b = camera.worldToScreen(sprite.rect.x, sprite.rect.y);
          assert(Math.abs(a.x - b.x) < 1e-4 && Math.abs(a.y - b.y) < 1e-4, `${packId} ${side}: wall art projects pixel-exactly`);
        }
      }
    }
  }
  passed += 1;

  // 6. Deterministic projection-preserving depth tie-breaker & monotonic transparent edge renderOrder.
  const sharedGroundA = { gx: 6.5, gz: 4.5 };
  const sharedGroundB = { gx: 5.5, gz: 5.5 };
  assert(Math.abs(depthSum(sharedGroundA) - depthSum(sharedGroundB)) < 1e-12, "test fixtures share identical tile depth sum");
  const tiedA = tieBreakGround(sharedGroundA, "desk-a:front:0");
  const tiedB = tieBreakGround(sharedGroundB, "desk-b:front:0");
  assert(Math.abs(depthSum(tiedA) - depthSum(tiedB)) > 1e-6, "coincident depth planes receive strictly distinct deterministic 3D depths");
  assert(Math.abs(depthSum(tiedA) - depthSum(sharedGroundA)) <= 0.004, "tie-breaker stays strictly within micro-offset budget");
  // Verify 0.000 px screen shift from the tie-breaker on the same world pixel.
  const ptBefore = planePointAt(sharedGroundA, 128, 352, proj);
  const ptAfter = planePointAt(tiedA, 128, 352, proj);
  const scrBefore = camera.project(ptBefore.x, ptBefore.y, ptBefore.z);
  const scrAfter = camera.project(ptAfter.x, ptAfter.y, ptAfter.z);
  assert(Math.abs(scrBefore.x - scrAfter.x) < 1e-6 && Math.abs(scrBefore.y - scrAfter.y) < 1e-6, "tie-breaker is strictly projection-preserving");
  // Verify monotonic back-to-front renderOrder for transparent edge blending (Fantasy desk (6,4) rot 0 vs research nook (5,4) rot 1).
  const backOrder = spriteRenderOrder({ gx: 5.5, gz: 4.5 });
  const frontOrder = spriteRenderOrder({ gx: 6.5, gz: 4.5 });
  assert(frontOrder > backOrder, `closer sprite gets strictly larger transparent edge renderOrder (${frontOrder} > ${backOrder})`);
  passed += 1;

  // 7. Rig view-ray tie-breaker invariance + per-part depthSumRenderOrder alignment with physical Z (P1-5).
  const rigFloor = { gx: 6.5, gz: 5.5 };
  const tieShiftA = viewRayShift(deterministicTieOffset("seat-alpha"), proj);
  const tieShiftB = viewRayShift(deterministicTieOffset("seat-beta"), proj);
  const rigBaseScr = camera.project(rigFloor.gx, 0.8, rigFloor.gz);
  const rigAScr = camera.project(rigFloor.gx + tieShiftA.x, 0.8 + tieShiftA.y, rigFloor.gz + tieShiftA.z);
  assert(
    Math.abs(rigAScr.x - rigBaseScr.x) < 1e-6 && Math.abs(rigAScr.y - rigBaseScr.y) < 1e-6,
    "viewRayShift keeps rig screen projection invariant to 0.000 px",
  );
  const depthSumA = rigFloor.gx + tieShiftA.x + rigFloor.gz + tieShiftA.z;
  const depthSumB = rigFloor.gx + tieShiftB.x + rigFloor.gz + tieShiftB.z;
  assert(Math.abs(depthSumA - depthSumB) > 1e-5, "two rigs at identical floor coords get strictly distinct 3D plane depths");
  // When a slightly rear rig's upper part (layer 8) physically sits closer to the camera than a slightly front rig's base part (layer 0),
  // their transparent edge renderOrders must agree with the physical Z-buffer plane order.
  const ppu = pxPerUnit(proj);
  const rearBase = 11.0;
  const frontBase = 11.005;
  const rearUpperPlane = rearBase + ((8 * RIG_LAYER_STEP_UNITS * ppu) * Math.SQRT2) / ppu;
  const frontLowerPlane = frontBase;
  assert(rearUpperPlane > frontLowerPlane, "fixture rear rig upper part is physically nearer than front rig base part");
  assert(
    depthSumRenderOrder(rearUpperPlane) > depthSumRenderOrder(frontLowerPlane),
    "part-level edge renderOrder matches physical 3D plane Z order across overlapping rigs",
  );
  passed += 1;

  // 8. Sampled-ray plane intersection depth is zoom- and screen-offset-invariant (P1-4).
  const zoomedOut = makeCamera();
  zoomedOut.zoomBy(-4);
  zoomedOut.update(1 / 60, true);
  const ownerPlane = 12.0; // e.g., lead standing at (6.0, 6.0)
  const headScreen = zoomedOut.project(6.0, 1.4, 6.0);
  for (const [dx, dy] of [
    [38, 18],
    [-38, 18],
    [0, -12],
  ] as const) {
    const ray = zoomedOut.rayAt(headScreen.x + dx, headScreen.y + dy);
    const denom = ray.ray.direction.x + ray.ray.direction.z;
    const tOwner = (ownerPlane - (ray.ray.origin.x + ray.ray.origin.z)) / denom;
    const tBehind = (ownerPlane - 0.1 - (ray.ray.origin.x + ray.ray.origin.z)) / denom;
    const tFront = (ownerPlane + 0.1 - (ray.ray.origin.x + ray.ray.origin.z)) / denom;
    assert(tBehind > tOwner - 0.05, `background plane behind owner never falsely occludes offset (${dx}, ${dy}) at low zoom`);
    assert(tFront < tOwner - 0.05, `foreground plane in front of owner accurately occludes offset (${dx}, ${dy}) at low zoom`);
  }
  passed += 1;

  // 9. Palette value equality across distinct object instances (P1-8).
  const palA = resolveCampusPalette();
  const palB = { ...palA };
  assert(palA !== palB && palettesEqual(palA, palB), "palettesEqual compares by value, not object identity");
  assert(!palettesEqual(palA, { ...palA, gold: palA.gold ^ 1 }), "palettesEqual detects field differences");
  passed += 1;

  // 10. Continuous floating-point transparent sort with explicit non-overlapping bands (P1-4).
  const makeItem = (id: number, band: number | null, depth: number, tie = 0, renderOrder = 0): TransparentRenderItem => {
    const obj = new Object3D();
    if (band !== null) setTransparentSortKey(obj, band, depth, tie);
    return { id, object: obj, groupOrder: 0, renderOrder, z: 0 };
  };
  // Two distinct floating-point depths that previously rounded to identical integer `780999`:
  const tightBack = makeItem(1, TRANSPARENT_BAND.worldSprites, 14.09986, 0);
  const tightFront = makeItem(2, TRANSPARENT_BAND.worldSprites, 14.09994, 0);
  assert(
    depthSumRenderOrder(14.09986) === depthSumRenderOrder(14.09994),
    "fixture confirms integer rounding would have collided",
  );
  assert(
    compareTransparentRenderItems(tightBack, tightFront) < 0 && compareTransparentRenderItems(tightFront, tightBack) > 0,
    "continuous transparent sort distinguishes sub-0.0001 floating-point depths without rounding collisions",
  );
  // Large-layout depth sums (e.g. 200+ on expanded rooms) stay strictly inside worldSprites below all overlay bands:
  const ordered = [
    makeItem(10, TRANSPARENT_BAND.lightingWash, 0),
    makeItem(11, TRANSPARENT_BAND.buildGhost, 52),
    makeItem(12, TRANSPARENT_BAND.buildGhost, 24),
    makeItem(13, TRANSPARENT_BAND.lightingGlow, 0),
    makeItem(14, TRANSPARENT_BAND.heldDrag, 0),
    makeItem(15, TRANSPARENT_BAND.worldFx, 8),
    makeItem(16, TRANSPARENT_BAND.worldSprites, 500.5),
    makeItem(17, TRANSPARENT_BAND.worldSprites, 200.25),
    makeItem(18, null, 0, 0, 20),
    makeItem(19, null, 0, 0, 5),
  ];
  ordered.sort(compareTransparentRenderItems);
  assert(
    ordered.map((item) => item.id).join(",") === "19,18,17,16,15,14,13,12,11,10",
    `banded transparent sort keeps depthSum=500 world sprites strictly below heldDrag/glow/ghost/wash (got ${ordered.map((i) => i.id).join(",")})`,
  );
  passed += 1;

  // 11. Approval seal multi-sample lead visibility & full 36 px button fitting inside usable viewport (P1-3).
  const checkInsideUsable = (pos: { x: number; y: number } | null, w: number, h: number, inset: number, label: string): void => {
    assert(pos !== null, `${label}: expected visible anchor`);
    if (!pos) return;
    const usableW = w - inset;
    assert(
      pos.x - APPROVAL_SEAL_HALF_W_PX >= 0 &&
        pos.x + APPROVAL_SEAL_HALF_W_PX <= usableW &&
        pos.y - APPROVAL_SEAL_HEIGHT_PX >= 0 &&
        pos.y <= h,
      `${label}: full seal box must stay inside [0,${usableW}]x[0,${h}] (got ${pos.x},${pos.y})`,
    );
  };
  // The seal goes to the side away from the raised hand.
  for (const side of [1, -1] as const) {
    const seal = resolveApprovalSealAnchor({
      headScreen: { x: 400, y: 200 },
      midScreen: { x: 400, y: 250 },
      viewport: { width: 800, height: 600 },
      rightInsetPx: 0,
      raisedHandSide: side,
      isPointOccluded: () => false,
    });
    assert(seal?.x === 400 - 38 * side, `seal avoids the raised hand on side ${side} (got ${seal?.x})`);
  }
  // Right-edge repro (500px viewport, lead at x=490): right (+38 -> 528) clips, must flip left (452, 234).
  const edgeSeal = resolveApprovalSealAnchor({
    headScreen: { x: 490, y: 200 },
    midScreen: { x: 490, y: 250 },
    viewport: { width: 500, height: 400 },
    rightInsetPx: 0,
    isPointOccluded: () => false,
  });
  checkInsideUsable(edgeSeal, 500, 400, 0, "right-edge lead");
  assert(edgeSeal?.x === 452 && edgeSeal?.y === 234, `right-edge lead flips to left shoulder (got ${edgeSeal?.x},${edgeSeal?.y})`);
  // Open Inspector drawer inset (900px viewport - 360px drawer = 540px usable, lead at x=510): must fit left of drawer.
  const drawerSeal = resolveApprovalSealAnchor({
    headScreen: { x: 510, y: 240 },
    midScreen: { x: 510, y: 290 },
    viewport: { width: 900, height: 600 },
    rightInsetPx: 360,
    isPointOccluded: () => false,
  });
  checkInsideUsable(drawerSeal, 900, 600, 360, "drawer-adjacent lead");
  assert(drawerSeal?.x === 472, `drawer-adjacent lead flips left of drawer (got ${drawerSeal?.x})`);
  // Multi-sample lead visibility: head occluded, upper torso clear -> seal STILL renders!
  const partialSeal = resolveApprovalSealAnchor({
    headScreen: { x: 300, y: 200 },
    midScreen: { x: 300, y: 250 },
    viewport: { width: 800, height: 600 },
    rightInsetPx: 0,
    isPointOccluded: (sx, sy) => sx === 300 && sy === 204,
  });
  checkInsideUsable(partialSeal, 800, 600, 0, "partially visible lead");
  // Fully occluded (both head and torso blocked) -> hidden (`null`).
  const hiddenSeal = resolveApprovalSealAnchor({
    headScreen: { x: 300, y: 200 },
    midScreen: { x: 300, y: 250 },
    viewport: { width: 800, height: 600 },
    rightInsetPx: 0,
    isPointOccluded: () => true,
  });
  assert(hiddenSeal === null, "fully occluded lead hides approval seal");
  // Extreme top-left corner clamp: still fits full 36 px button inside viewport.
  const cornerSeal = resolveApprovalSealAnchor({
    headScreen: { x: 10, y: 18 },
    midScreen: { x: 10, y: 60 },
    viewport: { width: 500, height: 400 },
    rightInsetPx: 0,
    isPointOccluded: () => false,
  });
  checkInsideUsable(cornerSeal, 500, 400, 0, "top-left corner lead");
  // Top-edge torso visibility repro (P1-2): head above top edge (y=-30), unobstructed torso at y=35 -> MUST fit full 36 px seal!
  const topTorsoSeal = resolveApprovalSealAnchor({
    headScreen: { x: 250, y: -30 },
    midScreen: { x: 250, y: 35 },
    viewport: { width: 500, height: 400 },
    rightInsetPx: 0,
    isPointOccluded: () => false,
  });
  checkInsideUsable(topTorsoSeal, 500, 400, 0, "top-edge visible torso");
  // Completely above viewport (both head y=-100 and torso y=-30 off-screen) -> hidden (`null`).
  const offTopSeal = resolveApprovalSealAnchor({
    headScreen: { x: 250, y: -100 },
    midScreen: { x: 250, y: -30 },
    viewport: { width: 500, height: 400 },
    rightInsetPx: 0,
    isPointOccluded: () => false,
  });
  assert(offTopSeal === null, "lead completely above viewport hides approval seal");
  // Off-left lead (both head and torso at x=-10) -> hidden (`null`).
  const offLeftSeal = resolveApprovalSealAnchor({
    headScreen: { x: -10, y: 200 },
    midScreen: { x: -10, y: 250 },
    viewport: { width: 900, height: 600 },
    rightInsetPx: 0,
    isPointOccluded: () => false,
  });
  assert(offLeftSeal === null, "lead horizontally off-left of viewport hides approval seal");
  // Lead hidden behind open Inspector drawer (900 - 360 = 540 usable, both samples at x=550) -> hidden (`null`).
  const behindDrawerSeal = resolveApprovalSealAnchor({
    headScreen: { x: 550, y: 200 },
    midScreen: { x: 550, y: 250 },
    viewport: { width: 900, height: 600 },
    rightInsetPx: 360,
    isPointOccluded: () => false,
  });
  assert(behindDrawerSeal === null, "lead horizontally behind Inspector drawer hides approval seal");
  passed += 1;

  // 12. Shared rig assets on scene-only themes resolve directly to pack-fantasy (P2-3).
  const modernRigUrls = resolveAssetCandidates("characters/gemini/front/head.webp", "modern", true);
  assert(
    modernRigUrls.length === 1 && (modernRigUrls[0]?.includes("/pack-fantasy/characters/gemini/front/head.webp") ?? false),
    `modern shared rig skips absent theme URL (got ${modernRigUrls.join(", ")})`,
  );
  const cyberSceneUrls = resolveAssetCandidates("furniture/desk.webp", "cyberpunk", false);
  assert(
    cyberSceneUrls.length === 2 &&
      (cyberSceneUrls[0]?.includes("/pack-cyberpunk/furniture/desk.webp") ?? false) &&
      (cyberSceneUrls[1]?.includes("/pack-fantasy/furniture/desk.webp") ?? false),
    "theme scene asset still checks active theme pack before pack-fantasy fallback",
  );
  passed += 1;

  // 13. 1x2 lounge/decor props (prop_sofa, prop_coffee_bar, prop_divider): w=1,h=2 footprint at rot 0,
  // distinct 2-strip depth planes across all 4 rotations, and bounding box centered on the 2 footprint cells.
  for (const [packId, furniture] of PACKS) {
    const artScale = computeArtScale(furniture);
    for (const id of ["prop_sofa", "prop_coffee_bar", "prop_divider"] as const) {
      const item = furniture.items[id];
      assert(item !== undefined, `${packId}: ships ${id}`);
      assert(item.footprint.w === 1 && item.footprint.h === 2, `${packId} ${id}: rot-0 footprint must be 1x2 (got ${item.footprint.w}x${item.footprint.h})`);
      for (const rot of [0, 1, 2, 3] as const) {
        const rotKey = rot === 0 ? "0" : rot === 1 ? "1" : rot === 2 ? "2" : "3";
        const fp = item.footprintsByRotation[rotKey];
        const expectW = rot % 2 === 0 ? 1 : 2;
        const expectH = rot % 2 === 0 ? 2 : 1;
        assert(fp.w === expectW && fp.h === expectH, `${packId} ${id} rot ${rot}: expected ${expectW}x${expectH}`);
        const layout = furnitureSpritePlanes(item, { ...AT, rot, kind: "decor" }, artScale, proj);
        assert(layout.cells.length === 2, `${packId} ${id} rot ${rot}: spans 2 cells`);
        const fronts = layout.planes.filter((p) => p.role === "front").sort((a, b) => a.rect.x - b.rect.x);
        assert(fronts.length === 2, `${packId} ${id} rot ${rot}: renders 2 vertical strips`);
        const s0 = fronts[0]!;
        const s1 = fronts[1]!;
        assert(s0.tile !== null && s1.tile !== null, `${packId} ${id} rot ${rot}: both strips have footprint tiles`);
        assert(cellKey(s0.tile.gx, s0.tile.gz) !== cellKey(s1.tile.gx, s1.tile.gz), `${packId} ${id} rot ${rot}: 2 strips occupy strictly distinct tiles`);
        assert(Math.abs(depthSum(s0.ground) - depthSum(s1.ground)) > 0.5, `${packId} ${id} rot ${rot}: 2 strips sit on distinct 3D depth planes`);
        const midGx = (layout.cells[0]!.gx + 0.5 + layout.cells[1]!.gx + 0.5) / 2;
        const midGz = (layout.cells[0]!.gz + 0.5 + layout.cells[1]!.gz + 0.5) / 2;
        const midWorld = gridToWorld(midGx, midGz, 0, proj);
        const boxCenterX = (s0.rect.x + (s1.rect.x + s1.rect.width)) / 2;
        const layerSpec = item.rotations?.[rotKey]?.frontLayer ?? item.layers.front!;
        const pivotWorldY = s0.rect.y + layerSpec.pivot.py * s0.rect.height;
        assert(Math.abs(boxCenterX - midWorld.x) < 1e-6, `${packId} ${id} rot ${rot}: sprite horizontal center matches 2-cell midpoint (${boxCenterX} vs ${midWorld.x})`);
        assert(Math.abs(pivotWorldY - midWorld.y) < 1e-6, `${packId} ${id} rot ${rot}: sprite base pivot matches 2-cell midpoint (${pivotWorldY} vs ${midWorld.y})`);
      }
    }
  }
  passed += 1;

  return { passed };
}
