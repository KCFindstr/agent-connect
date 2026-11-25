/**
 * Strict decoders for the art-pack JSON manifests. Each returns a fully typed object built field
 * by field (never a cast of the raw JSON) or throws `ManifestDecodeError`.
 */
import { DEFAULT_LAYER_ORDER } from "./constants";
import {
  expectArray,
  expectBoolean,
  expectNumber,
  expectPair,
  expectRecord,
  expectRecordOf,
  expectString,
  nullable,
  optionalBoolean,
  optionalNumber,
  optionalString,
  type JsonRecord,
} from "./jsonDecode";
import type {
  CurveKeyframes,
  FootprintSpec,
  FurnitureItemSpec,
  FurnitureLayerSpec,
  FurnitureManifest,
  FurnitureProjection,
  HeterochromiaSpec,
  IrisSpec,
  LayerName,
  LayerOrderMap,
  PackAssetEntry,
  PackManifest,
  RigBone,
  RigCharacterSpec,
  RigDragSpec,
  RigKinematics,
  RigManifest,
  RigPartSpec,
  RigViewSpec,
  RotationKey,
  SeatAnchorSpec,
  SeatLayerSpec,
  SeatedAdjustment,
  SpringSpec,
  TileKind,
  TileSpec,
  Vec2,
  VerticalStrip,
  WallSide,
} from "./types";

export const ROTATION_KEYS: readonly RotationKey[] = ["0", "1", "2", "3"];
const LAYER_NAMES = Object.keys(DEFAULT_LAYER_ORDER) as LayerName[];

function vec2(value: unknown, path: string): Vec2 {
  const r = expectRecord(value, path);
  return { x: expectNumber(r.x, `${path}.x`), y: expectNumber(r.y, `${path}.y`) };
}

function curve(value: unknown, path: string): CurveKeyframes {
  const pts = expectArray(value, path, expectPair);
  if (pts.length < 2) throw new Error(`Curve at "${path}" needs at least two keyframes`);
  return pts;
}

// ── rigs.json ───────────────────────────────────────────────────────────────

function rigBone(value: unknown, path: string): RigBone {
  const bone = expectString(value, path);
  if (bone === "pelvis" || bone === "torso" || bone === "neck") return bone;
  throw new Error(`Unknown rig bone "${bone}" at "${path}"`);
}

function rigPart(value: unknown, path: string): RigPartSpec {
  const r = expectRecord(value, path);
  return {
    file: expectString(r.file, `${path}.file`),
    leftFile: optionalString(r.leftFile, `${path}.leftFile`),
    width: expectNumber(r.width, `${path}.width`),
    height: expectNumber(r.height, `${path}.height`),
    parent: rigBone(r.parent, `${path}.parent`),
    scale: expectNumber(r.scale, `${path}.scale`),
    pivot: vec2(r.pivot, `${path}.pivot`),
    offset: vec2(r.offset, `${path}.offset`),
    farTint: optionalBoolean(r.farTint, `${path}.farTint`, false),
    hideWhenWalkWeightGt: nullable(r.hideWhenWalkWeightGt, `${path}.hideWhenWalkWeightGt`, expectNumber),
  };
}

function rigView(value: unknown, path: string): RigViewSpec {
  const r = expectRecord(value, path);
  const parts = expectRecordOf(r.parts, `${path}.parts`, rigPart);
  const zOrder = expectArray(r.zOrder, `${path}.zOrder`, expectString).filter((key) => key in parts);
  return { zOrder, parts };
}

function rigDrag(value: unknown, path: string): RigDragSpec {
  const r = expectRecord(value, path);
  return {
    file: expectString(r.file, `${path}.file`),
    width: expectNumber(r.width, `${path}.width`),
    height: expectNumber(r.height, `${path}.height`),
    scale: expectNumber(r.scale, `${path}.scale`),
    pivot: vec2(r.pivot, `${path}.pivot`),
    offsetY: expectNumber(r.offsetY, `${path}.offsetY`),
  };
}

function iris(value: unknown, path: string): IrisSpec {
  const r = expectRecord(value, path);
  return { color: expectString(r.color, `${path}.color`), hueDeg: expectNumber(r.hueDeg, `${path}.hueDeg`) };
}

function heterochromia(value: unknown, path: string): HeterochromiaSpec {
  const r: JsonRecord = value === undefined ? {} : expectRecord(value, path);
  const enabled = optionalBoolean(r.enabled, `${path}.enabled`, false);
  return {
    enabled,
    swapHeadKeyWhenFacingLeft: optionalBoolean(
      r.swapHeadKeyWhenFacingLeft,
      `${path}.swapHeadKeyWhenFacingLeft`,
      enabled,
    ),
    rightFacingHeadKey: optionalString(r.rightFacingHeadKey, `${path}.rightFacingHeadKey`),
    leftFacingHeadKey: optionalString(r.leftFacingHeadKey, `${path}.leftFacingHeadKey`),
    viewerLeftIris: nullable(r.viewerLeftIris, `${path}.viewerLeftIris`, iris),
    viewerRightIris: nullable(r.viewerRightIris, `${path}.viewerRightIris`, iris),
  };
}

function rigCharacter(value: unknown, path: string, key: string): RigCharacterSpec {
  const r = expectRecord(value, path);
  return {
    id: optionalString(r.id, `${path}.id`) ?? key,
    name: expectString(r.name, `${path}.name`),
    family: optionalString(r.family, `${path}.family`) ?? key,
    badge: optionalString(r.badge, `${path}.badge`) ?? "",
    accentColor: expectString(r.accentColor, `${path}.accentColor`),
    portrait: optionalString(r.portrait, `${path}.portrait`) ?? "",
    headH: expectNumber(r.headH, `${path}.headH`),
    legLen: expectNumber(r.legLen, `${path}.legLen`),
    hipY: expectNumber(r.hipY, `${path}.hipY`),
    torsoPivotY: expectNumber(r.torsoPivotY, `${path}.torsoPivotY`),
    neckOffset: vec2(r.neckOffset, `${path}.neckOffset`),
    heterochromia: heterochromia(r.heterochromia, `${path}.heterochromia`),
    drag: rigDrag(r.drag, `${path}.drag`),
    front: rigView(r.front, `${path}.front`),
    back: rigView(r.back, `${path}.back`),
  };
}

function spring(value: unknown, path: string): SpringSpec {
  const r = expectRecord(value, path);
  return { freqHz: expectNumber(r.freqHz, `${path}.freqHz`), zeta: expectNumber(r.zeta, `${path}.zeta`) };
}

function seatedAdjustment(value: unknown, path: string): SeatedAdjustment {
  const r = expectRecord(value, path);
  return {
    legRotDeg: expectNumber(r.legRotDeg, `${path}.legRotDeg`),
    legScaleY: expectNumber(r.legScaleY, `${path}.legScaleY`),
    legShiftX: expectNumber(r.legShiftX, `${path}.legShiftX`),
  };
}

function kinematics(value: unknown, path: string): RigKinematics {
  const r = expectRecord(value, path);
  const walk = expectRecord(r.walkCurves, `${path}.walkCurves`);
  const springs = expectRecord(r.springs, `${path}.springs`);
  const tint = expectRecord(r.farLimbTint, `${path}.farLimbTint`);
  const scales = expectRecord(r.scales, `${path}.scales`);
  const seated = expectRecord(r.seatedAdjustments, `${path}.seatedAdjustments`);
  return {
    fixedSpringHz: optionalNumber(r.fixedSpringHz, `${path}.fixedSpringHz`, 120),
    walkCurves: {
      pyCurve: curve(walk.pyCurve, `${path}.walkCurves.pyCurve`),
      squashCurve: curve(walk.squashCurve, `${path}.walkCurves.squashCurve`),
      legCurveDeg: curve(walk.legCurveDeg, `${path}.walkCurves.legCurveDeg`),
    },
    springs: {
      hair: spring(springs.hair, `${path}.springs.hair`),
      tail: spring(springs.tail, `${path}.springs.tail`),
      wing: spring(springs.wing, `${path}.springs.wing`),
    },
    farLimbTint: {
      rgba: expectString(tint.rgba, `${path}.farLimbTint.rgba`),
      hex: expectString(tint.hex, `${path}.farLimbTint.hex`),
      alpha: expectNumber(tint.alpha, `${path}.farLimbTint.alpha`),
    },
    scales: {
      lead: expectNumber(scales.lead, `${path}.scales.lead`),
      subagent: expectNumber(scales.subagent, `${path}.scales.subagent`),
    },
    seatedAdjustments: {
      front: seatedAdjustment(seated.front, `${path}.seatedAdjustments.front`),
      back: seatedAdjustment(seated.back, `${path}.seatedAdjustments.back`),
    },
  };
}

export function parseRigManifest(json: unknown): RigManifest {
  const r = expectRecord(json, "rigs");
  const characters = expectRecordOf(r.characters, "rigs.characters", rigCharacter);
  if (Object.keys(characters).length === 0) throw new Error("rigs.characters is empty");
  return {
    schemaVersion: expectString(r.schemaVersion, "rigs.schemaVersion"),
    packId: expectString(r.packId, "rigs.packId"),
    visualStyle: optionalString(r.visualStyle, "rigs.visualStyle") ?? "",
    kinematics: kinematics(r.kinematics, "rigs.kinematics"),
    characters,
  };
}

// ── furniture.json ──────────────────────────────────────────────────────────

function strip(value: unknown, path: string): VerticalStrip {
  const r = expectRecord(value, path);
  const anchor = expectRecord(r.tileAnchor, `${path}.tileAnchor`);
  return {
    stripIndex: expectNumber(r.stripIndex, `${path}.stripIndex`),
    x: expectNumber(r.x, `${path}.x`),
    y: expectNumber(r.y, `${path}.y`),
    width: expectNumber(r.width, `${path}.width`),
    height: expectNumber(r.height, `${path}.height`),
    tileAnchor: {
      dx: expectNumber(anchor.dx, `${path}.tileAnchor.dx`),
      dz: expectNumber(anchor.dz, `${path}.tileAnchor.dz`),
    },
    depthBias: optionalNumber(r.depthBias, `${path}.depthBias`, 0),
  };
}

function strips(value: unknown, path: string): VerticalStrip[] {
  return value === undefined || value === null ? [] : expectArray(value, path, strip);
}

function footprint(value: unknown, path: string): FootprintSpec {
  const r = expectRecord(value, path);
  return { w: expectNumber(r.w, `${path}.w`), h: expectNumber(r.h, `${path}.h`) };
}

function byRotation<T>(
  value: unknown,
  path: string,
  decode: (v: unknown, p: string) => T,
): Record<RotationKey, T> {
  const r = expectRecord(value, path);
  const pick = (key: RotationKey): T => decode(r[key], `${path}.${key}`);
  return { "0": pick("0"), "1": pick("1"), "2": pick("2"), "3": pick("3") };
}

function layerOrder(value: unknown, path: string): LayerOrderMap {
  const r: JsonRecord = value === undefined ? {} : expectRecord(value, path);
  const entries = LAYER_NAMES.map(
    (name) => [name, optionalNumber(r[name], `${path}.${name}`, DEFAULT_LAYER_ORDER[name])] as const,
  );
  return Object.fromEntries(entries) as Record<LayerName, number>;
}

function projection(value: unknown, path: string): FurnitureProjection {
  const r = expectRecord(value, path);
  const shadow: JsonRecord =
    r.proceduralShadow === undefined ? {} : expectRecord(r.proceduralShadow, `${path}.proceduralShadow`);
  return {
    kind: optionalString(r.kind, `${path}.kind`) ?? "isometric_2_to_1",
    tileWidthPx: expectNumber(r.tileWidthPx, `${path}.tileWidthPx`),
    tileHeightPx: expectNumber(r.tileHeightPx, `${path}.tileHeightPx`),
    depthSortKey:
      r.depthSortKey === undefined ? [] : expectArray(r.depthSortKey, `${path}.depthSortKey`, expectString),
    layerOrder: layerOrder(r.layerOrder, `${path}.layerOrder`),
    proceduralShadow: {
      enabled: optionalBoolean(shadow.enabled, `${path}.proceduralShadow.enabled`, true),
      color: optionalString(shadow.color, `${path}.proceduralShadow.color`) ?? "#2B1F1A",
      alpha: optionalNumber(shadow.alpha, `${path}.proceduralShadow.alpha`, 0.22),
    },
  };
}

function tileKind(value: unknown, path: string): TileKind {
  const kind = expectString(value, path);
  if (kind === "floor" || kind === "rug" || kind === "wall") return kind;
  throw new Error(`Unknown tile kind "${kind}" at "${path}"`);
}

function wallSide(value: unknown, path: string): WallSide | null {
  const side = optionalString(value, path);
  if (side === null) return null;
  if (side === "nw" || side === "ne") return side;
  throw new Error(`Unknown wall side "${side}" at "${path}"`);
}

function tile(value: unknown, path: string, key: string): TileSpec {
  const r = expectRecord(value, path);
  const anchor = expectRecord(r.anchor, `${path}.anchor`);
  return {
    id: optionalString(r.id, `${path}.id`) ?? key,
    name: optionalString(r.name, `${path}.name`) ?? key,
    kind: tileKind(r.kind, `${path}.kind`),
    side: wallSide(r.side, `${path}.side`),
    file: expectString(r.file, `${path}.file`),
    size: expectPair(r.size, `${path}.size`),
    footprint: footprint(r.footprint, `${path}.footprint`),
    anchor: { px: expectNumber(anchor.px, `${path}.anchor.px`), py: expectNumber(anchor.py, `${path}.anchor.py`) },
    verticalStrips: strips(r.verticalStrips, `${path}.verticalStrips`),
  };
}

function furnitureLayer(value: unknown, path: string): FurnitureLayerSpec {
  const r = expectRecord(value, path);
  const pivot = expectRecord(r.pivot, `${path}.pivot`);
  const offset: JsonRecord = r.offset === undefined ? {} : expectRecord(r.offset, `${path}.offset`);
  const width = expectNumber(r.width, `${path}.width`);
  const height = expectNumber(r.height, `${path}.height`);
  const decodedStrips = strips(r.verticalStrips, `${path}.verticalStrips`);
  return {
    file: expectString(r.file, `${path}.file`),
    width,
    height,
    verticalStrips:
      decodedStrips.length > 0
        ? decodedStrips
        : [{ stripIndex: 0, x: 0, y: 0, width, height, tileAnchor: { dx: 0, dz: 0 }, depthBias: 0 }],
    pivot: { px: expectNumber(pivot.px, `${path}.pivot.px`), py: expectNumber(pivot.py, `${path}.pivot.py`) },
    offset: {
      dx: optionalNumber(offset.dx, `${path}.offset.dx`, 0),
      dy: optionalNumber(offset.dy, `${path}.offset.dy`, 0),
    },
    depthOffset: optionalNumber(r.depthOffset, `${path}.depthOffset`, 0),
  };
}

function seatAnchor(value: unknown, path: string): SeatAnchorSpec {
  const r = expectRecord(value, path);
  return {
    dx: expectNumber(r.dx, `${path}.dx`),
    dz: expectNumber(r.dz, `${path}.dz`),
    isBack: expectBoolean(r.isBack, `${path}.isBack`),
    facing: expectNumber(r.facing, `${path}.facing`) < 0 ? -1 : 1,
  };
}

function seatLayer(value: unknown, path: string): SeatLayerSpec {
  const r = expectRecord(value, path);
  const sit: JsonRecord = r.sitOffsetPx === undefined ? {} : expectRecord(r.sitOffsetPx, `${path}.sitOffsetPx`);
  return {
    anchorByRotation: byRotation(r.anchorByRotation, `${path}.anchorByRotation`, seatAnchor),
    sitOffsetPx: {
      dx: optionalNumber(sit.dx, `${path}.sitOffsetPx.dx`, 0),
      dy: optionalNumber(sit.dy, `${path}.sitOffsetPx.dy`, 0),
    },
  };
}

function item(value: unknown, path: string, key: string): FurnitureItemSpec {
  const r = expectRecord(value, path);
  const layers = expectRecord(r.layers, `${path}.layers`);
  const shadow = expectRecord(r.shadow, `${path}.shadow`);
  const baseFootprint = footprint(r.footprint, `${path}.footprint`);
  const category = expectString(r.category, `${path}.category`);
  return {
    id: optionalString(r.id, `${path}.id`) ?? key,
    name: optionalString(r.name, `${path}.name`) ?? key,
    category: category === "station" ? "station" : "prop",
    stationKind: optionalString(r.stationKind, `${path}.stationKind`),
    footprint: baseFootprint,
    footprintsByRotation:
      r.footprintsByRotation === undefined
        ? {
            "0": baseFootprint,
            "1": { w: baseFootprint.h, h: baseFootprint.w },
            "2": baseFootprint,
            "3": { w: baseFootprint.h, h: baseFootprint.w },
          }
        : byRotation(r.footprintsByRotation, `${path}.footprintsByRotation`, footprint),
    layers: {
      back: nullable(layers.back, `${path}.layers.back`, furnitureLayer),
      seat: nullable(layers.seat, `${path}.layers.seat`, seatLayer),
      front: nullable(layers.front, `${path}.layers.front`, furnitureLayer),
    },
    shadow: {
      rx: expectNumber(shadow.rx, `${path}.shadow.rx`),
      ry: expectNumber(shadow.ry, `${path}.shadow.ry`),
      offsetY: optionalNumber(shadow.offsetY, `${path}.shadow.offsetY`, 0),
    },
  };
}

export function parseFurnitureManifest(json: unknown): FurnitureManifest {
  const r = expectRecord(json, "furniture");
  return {
    schemaVersion: expectString(r.schemaVersion, "furniture.schemaVersion"),
    packId: expectString(r.packId, "furniture.packId"),
    projection: projection(r.projection, "furniture.projection"),
    tiles: expectRecordOf(r.tiles, "furniture.tiles", tile),
    items: expectRecordOf(r.items, "furniture.items", item),
  };
}

// ── manifest.json ───────────────────────────────────────────────────────────

function assetEntry(value: unknown, path: string): PackAssetEntry {
  const r = expectRecord(value, path);
  return {
    id: expectString(r.id, `${path}.id`),
    file: expectString(r.file, `${path}.file`),
    width: expectNumber(r.width, `${path}.width`),
    height: expectNumber(r.height, `${path}.height`),
    bytes: optionalNumber(r.bytes, `${path}.bytes`, 0),
    sha256: optionalString(r.sha256, `${path}.sha256`) ?? "",
  };
}

export function parsePackManifest(json: unknown): PackManifest {
  const r = expectRecord(json, "manifest");
  const manifests = expectRecord(r.manifests, "manifest.manifests");
  const stats: JsonRecord = r.stats === undefined ? {} : expectRecord(r.stats, "manifest.stats");
  return {
    schemaVersion: expectString(r.schemaVersion, "manifest.schemaVersion"),
    packId: expectString(r.packId, "manifest.packId"),
    name: optionalString(r.name, "manifest.name") ?? "",
    license: optionalString(r.license, "manifest.license") ?? "",
    style: optionalString(r.style, "manifest.style") ?? "",
    manifests: {
      rigs: expectString(manifests.rigs, "manifest.manifests.rigs"),
      furniture: expectString(manifests.furniture, "manifest.manifests.furniture"),
    },
    stats: {
      totalWebpCount: optionalNumber(stats.totalWebpCount, "manifest.stats.totalWebpCount", 0),
      totalBytes: optionalNumber(stats.totalBytes, "manifest.stats.totalBytes", 0),
      countsByCategory:
        stats.countsByCategory === undefined
          ? {}
          : expectRecordOf(stats.countsByCategory, "manifest.stats.countsByCategory", expectNumber),
    },
    assets: expectRecordOf(r.assets, "manifest.assets", (entries, path) =>
      expectArray(entries, path, assetEntry),
    ),
  };
}
