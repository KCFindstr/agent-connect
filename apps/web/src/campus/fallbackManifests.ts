/**
 * Built-in defaults used only when `rigs.json` / `furniture.json` fail to load or validate.
 * They reference the same pack-relative WebP paths, so real art still loads when only the JSON is
 * broken; if the art is missing too, `AssetPackLoader` substitutes procedural textures.
 */
import { DEFAULT_LAYER_ORDER, DEFAULT_TILE_HEIGHT_PX, DEFAULT_TILE_WIDTH_PX } from "./constants";
import { DEFAULT_RIG_PERSONALITY } from "./manifestParsers";
import { LEG_CURVE, PY_CURVE, SQ_CURVE } from "./SpringPhysics";
import type {
  FootprintSpec,
  FurnitureItemSpec,
  FurnitureLayerSpec,
  FurnitureManifest,
  FurnitureRotationSpec,
  RigCharacterSpec,
  RigManifest,
  RigPartSpec,
  RigViewSpec,
  RotationKey,
  SeatAnchorSpec,
  TileSpec,
  VerticalStrip,
} from "./types";

// ── Rigs ────────────────────────────────────────────────────────────────────

type PartSeed = readonly [
  name: string,
  file: string,
  parent: RigPartSpec["parent"],
  scale: number,
  pivotX: number,
  pivotY: number,
  offsetX: number,
  offsetY: number,
  farTint: boolean,
];

function part(family: string, seed: PartSeed): RigPartSpec {
  const [, file, parent, scale, pivotX, pivotY, offsetX, offsetY, farTint] = seed;
  return {
    file: `characters/${family}/${file}.webp`,
    leftFile: null,
    width: 240,
    height: 260,
    parent,
    parentPart: null,
    socket: null,
    followRotation: 1,
    scale,
    pivot: { x: pivotX, y: pivotY },
    offset: { x: offsetX, y: offsetY },
    farTint,
    hideWhenWalkWeightGt: null,
    deform: null,
  };
}

function view(family: string, seeds: readonly PartSeed[]): RigViewSpec {
  const parts: Record<string, RigPartSpec> = {};
  for (const seed of seeds) parts[seed[0]] = part(family, seed);
  return { zOrder: seeds.map((s) => s[0]), parts };
}

const FRONT_CORE: readonly PartSeed[] = [
  ["backHair", "backHair", "neck", 0.66, 0.58, 0.08, -20, -30, false],
  ["armFar", "armFar", "torso", 0.42, 0.36, 0.1, 16, -48, true],
  ["legFar", "legFar", "pelvis", 0.36, 0.45, 0.1, 10, -2, true],
  ["legNear", "legNear", "pelvis", 0.38, 0.45, 0.1, -10, 0, false],
  ["torso", "torso", "torso", 0.6, 0.52, 0.58, -2, 0, false],
  ["armNear", "armNear", "torso", 0.44, 0.36, 0.1, -16, -46, false],
  ["head", "head", "neck", 0.6, 0.55, 0.83, 0, 2, false],
];

const BACK_CORE: readonly PartSeed[] = [
  ["armFar", "armFar", "torso", 0.42, 0.36, 0.1, 16, -48, true],
  ["legFar", "backLeg", "pelvis", 0.36, 0.48, 0.1, 12, -2, true],
  ["legNear", "backLeg", "pelvis", 0.38, 0.48, 0.1, -10, 0, false],
  ["torso", "backTorso", "torso", 0.6, 0.5, 0.58, -2, 0, false],
  ["armNear", "armNear", "torso", 0.44, 0.36, 0.1, -16, -46, false],
  ["head", "backHead", "neck", 0.72, 0.52, 0.48, -2, -20, false],
];

const TAIL_FRONT: PartSeed = ["tail", "tail", "pelvis", 0.58, 0.86, 0.26, -26, 2, false];
const TAIL_BACK: PartSeed = ["tail", "tail", "torso", 0.56, 0.86, 0.26, -24, 14, false];

function character(
  family: string,
  name: string,
  accentColor: string,
  extras: { front: readonly PartSeed[]; back: readonly PartSeed[] },
): RigCharacterSpec {
  const front = view(family, [...extras.front, ...FRONT_CORE]);
  const back = view(family, [...BACK_CORE.slice(0, 5), ...extras.back, ...BACK_CORE.slice(5)]);
  return {
    id: family,
    name,
    family,
    badge: "",
    accentColor,
    portrait: `portraits/portrait_${family}.webp`,
    headH: 108,
    legLen: 92,
    hipY: -92,
    torsoPivotY: -12,
    neckOffset: { x: 4, y: -60 },
    heterochromia: {
      enabled: false,
      swapHeadKeyWhenFacingLeft: false,
      rightFacingHeadKey: null,
      leftFacingHeadKey: null,
      viewerLeftIris: null,
      viewerRightIris: null,
    },
    drag: {
      file: `characters/${family}/drag.webp`,
      width: 230,
      height: 300,
      scale: 0.85,
      pivot: { x: 0.5, y: 0.08 },
      offsetY: -210,
    },
    front,
    back,
    personality: DEFAULT_RIG_PERSONALITY,
    expressions: {},
    armVariants: {},
  };
}

export function createFallbackRigManifest(): RigManifest {
  const wingFar: PartSeed = ["wingFar", "wing", "torso", 0.5, 0.9, 0.22, -10, -50, true];
  const wingNear: PartSeed = ["wingNear", "wing", "torso", 0.54, 0.9, 0.22, -20, -44, false];
  return {
    schemaVersion: "fallback",
    packId: "pack-default",
    visualStyle: "procedural fallback",
    kinematics: {
      fixedSpringHz: 120,
      walkCurves: { pyCurve: PY_CURVE, squashCurve: SQ_CURVE, legCurveDeg: LEG_CURVE },
      springs: {
        hair: { freqHz: 3.2, zeta: 0.35 },
        tail: { freqHz: 1.9, zeta: 0.3 },
        wing: { freqHz: 4.0, zeta: 0.4 },
      },
      farLimbTint: { rgba: "rgba(38, 28, 68, 0.18)", hex: "#261C44", alpha: 0.18 },
      scales: { lead: 0.49, subagent: 0.31 },
      seatedAdjustments: {
        front: { legRotDeg: -20, legScaleY: 0.86, legShiftX: 5, kneeFoldDeg: 0 },
        back: { legRotDeg: -16, legScaleY: 0.86, legShiftX: 5, kneeFoldDeg: 0 },
      },
    },
    characters: {
      gemini: character("gemini", "Gemini", "#a78bfa", { front: [TAIL_FRONT], back: [TAIL_BACK] }),
      claude: character("claude", "Claude", "#fb923c", { front: [], back: [] }),
      gpt: character("gpt", "GPT", "#818cf8", {
        front: [TAIL_FRONT, wingFar, wingNear],
        back: [TAIL_BACK, wingFar, wingNear],
      }),
    },
  };
}

// ── Furniture ───────────────────────────────────────────────────────────────

type RotationIndex = 0 | 1 | 2 | 3;

function perRotation<T>(build: (key: RotationKey, rot: RotationIndex) => T): Record<RotationKey, T> {
  return { "0": build("0", 0), "1": build("1", 1), "2": build("2", 2), "3": build("3", 3) };
}

/** Mirrored views (SW / NE) swap which half sorts deeper, exactly as `furniture.json` authors them. */
function strips(width: number, height: number, count: 1 | 2, mirrored = false): VerticalStrip[] {
  if (count === 1) return [{ stripIndex: 0, x: 0, y: 0, width, height, tileAnchor: { dx: 0, dz: 0 }, depthBias: 0 }];
  const half = Math.floor(width / 2);
  return [
    { stripIndex: 0, x: 0, y: 0, width: half, height, tileAnchor: { dx: 0, dz: mirrored ? 1 : 0 }, depthBias: mirrored ? 0.5 : 0 },
    { stripIndex: 1, x: half, y: 0, width: width - half, height, tileAnchor: { dx: mirrored ? 0 : 1, dz: 0 }, depthBias: mirrored ? 0 : 0.5 },
  ];
}

function layer(file: string, width: number, height: number, stripCount: 1 | 2, pivotY: number, depthOffset: number, dy = 0): FurnitureLayerSpec {
  return {
    file,
    width,
    height,
    verticalStrips: strips(width, height, stripCount),
    pivot: { px: 0.5, py: pivotY },
    offset: { dx: 0, dy },
    depthOffset,
  };
}

function seatAnchors(reach: number): Record<RotationKey, SeatAnchorSpec> {
  return {
    "0": { dx: reach, dz: 0, isBack: true, facing: -1 },
    "1": { dx: 0, dz: reach, isBack: true, facing: 1 },
    "2": { dx: -reach, dz: 0, isBack: false, facing: 1 },
    "3": { dx: 0, dz: -reach, isBack: false, facing: -1 },
  };
}

/** Authored SE and NW views of one layer; SW and NE mirror them. */
interface DirectionalArt {
  se: FurnitureLayerSpec;
  nw: FurnitureLayerSpec;
}

interface StationViews {
  front: DirectionalArt;
  chair: DirectionalArt | null;
}

type ViewSize = readonly [width: number, height: number, pivotY: number];

function directional(stem: string, se: ViewSize, nw: ViewSize, stripCount: 1 | 2, depthOffset: number): DirectionalArt {
  return {
    se: layer(`furniture/${stem}_se.webp`, se[0], se[1], stripCount, se[2], depthOffset),
    nw: layer(`furniture/${stem}_nw.webp`, nw[0], nw[1], stripCount, nw[2], depthOffset),
  };
}

const STATION_DIRECTIONS = ["SE", "SW", "NW", "NE"] as const;
/** A seated character faces its station: the opposite compass direction. */
const SIT_DIRECTIONS = ["NW", "NE", "SE", "SW"] as const;

interface ItemSeed {
  id: string;
  category: "station" | "prop";
  stationKind: string | null;
  front: FurnitureLayerSpec;
  back?: FurnitureLayerSpec;
  seatReach?: number;
  sitDy?: number;
  wide: boolean;
  /** Optional explicit rot-0 footprint override (e.g. `1x2` for wide lounge props spanning `gz`). */
  footprint?: FootprintSpec;
  shadow: readonly [rx: number, ry: number, offsetY: number];
  /** Grid-locked 4-direction art (rotatable stations only). */
  views?: StationViews;
}

const OFFSETS_1X2: Readonly<Record<RotationKey, { dx: number; dy: number }>> = {
  "0": { dx: -32, dy: 16 },
  "1": { dx: 32, dy: -16 },
  "2": { dx: 32, dy: -16 },
  "3": { dx: -32, dy: 16 },
};

function rotationSpecs(
  seed: ItemSeed,
  footprints: Record<RotationKey, FootprintSpec>,
): Record<RotationKey, FurnitureRotationSpec> | null {
  const views = seed.views;
  if (!views) return null;
  const seats = seed.seatReach === undefined ? null : seatAnchors(seed.seatReach);
  const is1x2 = footprints["0"].w === 1 && footprints["0"].h === 2;
  return perRotation((key, rot) => {
    const mirrored = rot % 2 === 1;
    // SE / SW sitters show their back to the camera, so the chair backrest covers them.
    const backToCamera = rot < 2;
    const view = (art: DirectionalArt, apply1x2Offset: boolean): FurnitureLayerSpec => {
      const base = backToCamera ? art.se : art.nw;
      const count = base.verticalStrips.length > 1 ? 2 : 1;
      const offset = apply1x2Offset && is1x2 ? { ...OFFSETS_1X2[key] } : base.offset;
      return {
        ...base,
        offset,
        verticalStrips: mirrored ? strips(base.width, base.height, count, true) : base.verticalStrips,
      };
    };
    const seat = seats?.[key] ?? null;
    return {
      dir: STATION_DIRECTIONS[rot],
      flipX: mirrored,
      footprint: footprints[key],
      frontLayer: view(views.front, true),
      backLayer: views.chair ? view(views.chair, false) : null,
      chairDrawOrder: views.chair ? (backToCamera ? "in_front_of_character" : "behind_character") : null,
      seatAnchorGrid: seat ? { dx: seat.dx, dz: seat.dz } : null,
      sitOffsetPx: seat ? { dx: 0, dy: seed.sitDy ?? 0 } : null,
      sitFacing: seat ? { dir: SIT_DIRECTIONS[rot], isBack: seat.isBack, facing: seat.facing } : null,
    };
  });
}

function item(seed: ItemSeed): FurnitureItemSpec {
  const footprint: FootprintSpec = seed.footprint ?? (seed.wide ? { w: 2, h: 1 } : { w: 1, h: 1 });
  const rotated: FootprintSpec = { w: footprint.h, h: footprint.w };
  const footprints = perRotation((_, rot) => (rot % 2 === 0 ? footprint : rotated));
  const front =
    footprint.w === 1 && footprint.h === 2
      ? { ...seed.front, offset: { ...OFFSETS_1X2["0"] } }
      : seed.front;
  return {
    id: seed.id,
    name: seed.id,
    category: seed.category,
    stationKind: seed.stationKind,
    footprint,
    footprintsByRotation: footprints,
    layers: {
      back: seed.back ?? null,
      seat:
        seed.seatReach === undefined
          ? null
          : { anchorByRotation: seatAnchors(seed.seatReach), sitOffsetPx: { dx: 0, dy: seed.sitDy ?? 0 } },
      front,
    },
    shadow: { rx: seed.shadow[0], ry: seed.shadow[1], offsetY: seed.shadow[2] },
    rotations: rotationSpecs(seed, footprints),
  };
}

function tile(id: string, kind: TileSpec["kind"], file: string, size: readonly [number, number], extra: Partial<TileSpec> = {}): TileSpec {
  return {
    id,
    name: id,
    kind,
    side: null,
    file,
    size,
    footprint: { w: 1, h: 1 },
    anchor: { px: 0.5, py: 0.48 },
    verticalStrips: [],
    ...extra,
  };
}

export function createFallbackFurnitureManifest(): FurnitureManifest {
  const chair = layer("furniture/chair_back.webp", 313, 352, 1, 0.86, -0.15, 10);
  const chairViews: DirectionalArt = {
    se: layer("furniture/chair_back_se.webp", 248, 296, 1, 0.82, 0.08, 4),
    nw: layer("furniture/chair_front_nw.webp", 226, 331, 1, 0.82, -0.15, 2),
  };
  const wallStrips = (first: { dx: number; dz: number }, second: { dx: number; dz: number }): VerticalStrip[] => [
    { stripIndex: 0, x: 0, y: 0, width: 204, height: 512, tileAnchor: first, depthBias: 0 },
    { stripIndex: 1, x: 204, y: 0, width: 204, height: 512, tileAnchor: second, depthBias: 0.5 },
  ];
  const items: FurnitureItemSpec[] = [
    item({ id: "coding_desk", category: "station", stationKind: "code", front: layer("furniture/desk_front.webp", 468, 442, 2, 0.82, 0.18), back: chair, seatReach: 0.88, sitDy: -14, wide: true, shadow: [58, 26, 6], views: { front: directional("desk_front", [472, 441, 0.75], [472, 486, 0.78], 2, 0.18), chair: chairViews } }),
    item({ id: "browser_bay", category: "station", stationKind: "browser", front: layer("furniture/browser_bay.webp", 488, 502, 2, 0.82, 0.18), back: chair, seatReach: 0.92, sitDy: -14, wide: true, shadow: [62, 28, 6], views: { front: directional("browser_bay", [486, 509, 0.77], [486, 479, 0.78], 2, 0.18), chair: chairViews } }),
    item({ id: "whiteboard", category: "station", stationKind: "whiteboard", front: layer("furniture/whiteboard.webp", 372, 469, 1, 0.88, 0), seatReach: 0.9, wide: false, shadow: [42, 18, 4], views: { front: directional("whiteboard", [325, 468, 0.83], [320, 468, 0.83], 1, 0), chair: null } }),
    item({ id: "drawing_corner", category: "station", stationKind: "draw", front: layer("furniture/drawing_corner.webp", 284, 512, 1, 0.88, 0.12), seatReach: 0.85, wide: false, shadow: [38, 18, 4], views: { front: directional("drawing_corner", [263, 504, 0.85], [274, 504, 0.85], 1, 0.12), chair: null } }),
    item({ id: "research_nook", category: "station", stationKind: "research", front: layer("furniture/research_nook.webp", 276, 512, 2, 0.88, 0), seatReach: 0.88, wide: true, shadow: [44, 20, 4], views: { front: directional("research_nook", [229, 512, 0.85], [238, 512, 0.85], 2, 0), chair: null } }),
    item({ id: "quest_bell", category: "station", stationKind: "quest_bell", front: layer("furniture/quest_bell.webp", 325, 477, 1, 0.88, 0), wide: false, shadow: [38, 18, 4], views: { front: directional("quest_bell", [334, 476, 0.81], [338, 476, 0.81], 1, 0), chair: null } }),
    item({ id: "prop_plant", category: "prop", stationKind: null, front: layer("furniture/prop_plant.webp", 398, 512, 1, 0.9, 0), wide: false, shadow: [30, 14, 4] }),
    item({ id: "prop_cafe", category: "prop", stationKind: null, front: layer("furniture/prop_cafe.webp", 470, 502, 1, 0.86, 0), wide: false, shadow: [40, 19, 5] }),
    item({ id: "prop_lantern", category: "prop", stationKind: null, front: layer("furniture/prop_lantern.webp", 147, 512, 1, 0.92, 0), wide: false, shadow: [22, 11, 3] }),
    item({ id: "prop_sofa", category: "prop", stationKind: null, front: layer("furniture/prop_sofa_se.webp", 467, 497, 2, 0.781, 0), wide: true, footprint: { w: 1, h: 2 }, shadow: [58, 26, 5], views: { front: directional("prop_sofa", [467, 497, 0.781], [459, 438, 0.756], 2, 0), chair: null } }),
    item({ id: "prop_coffee_bar", category: "prop", stationKind: null, front: layer("furniture/prop_coffee_bar_se.webp", 449, 508, 2, 0.796, 0), wide: true, footprint: { w: 1, h: 2 }, shadow: [58, 26, 5], views: { front: directional("prop_coffee_bar", [449, 508, 0.796], [468, 512, 0.781], 2, 0), chair: null } }),
    item({ id: "prop_arcade", category: "prop", stationKind: null, front: layer("furniture/prop_arcade_se.webp", 209, 498, 1, 0.897, 0), wide: false, shadow: [34, 16, 4], views: { front: directional("prop_arcade", [209, 498, 0.897], [208, 507, 0.900], 1, 0), chair: null } }),
    item({ id: "prop_cat_tree", category: "prop", stationKind: null, front: layer("furniture/prop_cat_tree.webp", 306, 502, 1, 0.88, 0), wide: false, shadow: [32, 15, 4] }),
    item({ id: "prop_trophy_case", category: "prop", stationKind: null, front: layer("furniture/prop_trophy_case_se.webp", 245, 511, 1, 0.87, 0), wide: false, shadow: [34, 16, 4], views: { front: directional("prop_trophy_case", [245, 511, 0.87], [245, 512, 0.87], 1, 0), chair: null } }),
    item({ id: "prop_divider", category: "prop", stationKind: null, front: layer("furniture/prop_divider_se.webp", 406, 509, 2, 0.788, 0), wide: true, footprint: { w: 1, h: 2 }, shadow: [54, 22, 5], views: { front: directional("prop_divider", [406, 509, 0.788], [400, 508, 0.790], 2, 0), chair: null } }),
  ];
  return {
    schemaVersion: "fallback",
    packId: "pack-default",
    projection: {
      kind: "isometric_2_to_1",
      tileWidthPx: DEFAULT_TILE_WIDTH_PX,
      tileHeightPx: DEFAULT_TILE_HEIGHT_PX,
      depthSortKey: ["gx + gz", "gz", "layerOrder"],
      layerOrder: DEFAULT_LAYER_ORDER,
      proceduralShadow: { enabled: true, color: "#2B1F1A", alpha: 0.22 },
    },
    tiles: {
      tile_wood: tile("tile_wood", "floor", "tiles/tile_wood.webp", [416, 222]),
      tile_stone: tile("tile_stone", "floor", "tiles/tile_stone.webp", [416, 222]),
      tile_accent: tile("tile_accent", "floor", "tiles/tile_accent.webp", [416, 222]),
      rug_pod: tile("rug_pod", "rug", "tiles/rug_pod.webp", [512, 256], {
        footprint: { w: 2, h: 2 },
        anchor: { px: 0.5, py: 0.5 },
      }),
      wall_window: tile("wall_window", "wall", "tiles/wall_window.webp", [408, 512], {
        side: "nw",
        footprint: { w: 2, h: 1 },
        anchor: { px: 0.5, py: 0.85 },
        verticalStrips: wallStrips({ dx: 0, dz: 0 }, { dx: 1, dz: 0 }),
      }),
      wall_wood: tile("wall_wood", "wall", "tiles/wall_wood.webp", [408, 512], {
        side: "ne",
        footprint: { w: 1, h: 2 },
        anchor: { px: 0.5, py: 0.85 },
        verticalStrips: wallStrips({ dx: 0, dz: 1 }, { dx: 0, dz: 0 }),
      }),
    },
    items: Object.fromEntries(items.map((spec) => [spec.id, spec])),
  };
}
