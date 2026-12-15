/**
 * Bundled static art-pack manifests (`rigs.json` and per-theme `furniture.json`).
 * Structural validation of the JSON packs lives in unit tests instead of runtime parsers.
 */
import cyberpunkFurnitureJson from "../../../../assets/pack-cyberpunk/furniture.json";
import defaultFurnitureJson from "../../../../assets/pack-fantasy/furniture.json";
import defaultRigsJson from "../../../../assets/pack-fantasy/rigs.json";
import modernFurnitureJson from "../../../../assets/pack-modern/furniture.json";
import { DEFAULT_GUILD_THEME } from "../ui";
import type {
  ChairDrawOrder,
  CurveKeyframes,
  FurnitureDirection,
  FurnitureItemSpec,
  FurnitureLayerSpec,
  FurnitureManifest,
  FurnitureRotationSpec,
  GuildTheme,
  HeterochromiaSpec,
  RigArmVariantKey,
  RigArmVariantMap,
  RigArmVariantSpec,
  RigBone,
  RigCharacterSpec,
  RigDeformKind,
  RigDeformSpec,
  RigExpressionKey,
  RigExpressionMap,
  RigExpressionOverlaySpec,
  RigKinematics,
  RigManifest,
  RigPartSpec,
  RigViewSpec,
  RotationKey,
  SitFacingSpec,
  TileKind,
  TileSpec,
  WallSide,
} from "./types";

type RawCurveKeyframes = readonly (readonly number[])[];
type RawKinematics = Omit<RigKinematics, "walkCurves"> & {
  walkCurves: {
    pyCurve: RawCurveKeyframes;
    squashCurve: RawCurveKeyframes;
    legCurveDeg: RawCurveKeyframes;
  };
};
type RawDeform = Pick<RigDeformSpec, "root" | "axis" | "segments"> & {
  kind: string;
  stiffness?: number | null;
  weightPower?: number | null;
  blend?: number | null;
  band?: RigDeformSpec["band"];
};
type RawPart = Pick<RigPartSpec, "file" | "width" | "height" | "scale" | "pivot" | "offset"> &
  Omit<Partial<RigPartSpec>, "parent" | "deform"> & { parent: string; deform?: RawDeform | null };
type RawView = { zOrder: readonly string[]; parts: Readonly<Record<string, RawPart>> };
type RawExpression = Pick<RigExpressionOverlaySpec, "src" | "rect"> & Partial<RigExpressionOverlaySpec>;
type RawArmVariant = Pick<RigArmVariantSpec, "file" | "width" | "height" | "pivot"> & Partial<RigArmVariantSpec>;
type RawCharacter = Omit<RigCharacterSpec, "heterochromia" | "front" | "back" | "expressions" | "armVariants"> & {
  heterochromia: Partial<HeterochromiaSpec> & { enabled: boolean };
  front: RawView;
  back: RawView;
  expressions?: Readonly<Record<string, RawExpression | undefined>>;
  armVariants?: Readonly<Record<string, RawArmVariant | undefined>>;
};
type RawRigJson = Omit<RigManifest, "kinematics" | "characters"> & {
  kinematics: RawKinematics;
  characters: Readonly<Record<string, RawCharacter>>;
};

type RawTile = Omit<TileSpec, "kind" | "side" | "size" | "verticalStrips"> & {
  kind: string;
  side?: string | null;
  size: readonly number[];
  verticalStrips?: TileSpec["verticalStrips"] | null;
};
type RawLayer = Pick<FurnitureLayerSpec, "file" | "width" | "height" | "pivot"> & {
  seatBaseFile?: string | null;
  verticalStrips?: FurnitureLayerSpec["verticalStrips"] | null;
  offset?: FurnitureLayerSpec["offset"] | null;
  depthOffset?: number | null;
};
type RawSitFacing = { dir: string; isBack: boolean; facing: number };
type RawRotation = Pick<FurnitureRotationSpec, "flipX" | "footprint"> & {
  dir: string;
  frontLayer: RawLayer;
  backLayer?: RawLayer | null;
  chairDrawOrder?: string | null;
  seatAnchorGrid?: FurnitureRotationSpec["seatAnchorGrid"];
  sitOffsetPx?: FurnitureRotationSpec["sitOffsetPx"];
  sitFacing?: RawSitFacing | null;
};
type RawItem = Pick<FurnitureItemSpec, "id" | "name" | "footprint" | "footprintsByRotation"> & {
  category: string;
  stationKind?: string | null;
  layers: { back?: RawLayer | null; front?: RawLayer | null };
  shadow: { rx: number; ry: number; offsetY?: number | null };
  rotations?: Readonly<Record<RotationKey, RawRotation>> | null;
};
type RawFurnitureJson = Omit<FurnitureManifest, "tiles" | "items"> & {
  tiles: Readonly<Record<string, RawTile>>;
  items: Readonly<Record<string, RawItem>>;
};

function isRigBone(value: string): value is RigBone {
  return value === "pelvis" || value === "torso" || value === "neck";
}

function toPair(pair: readonly number[], label: string): readonly [number, number] {
  const [a, b] = pair;
  if (pair.length !== 2 || a === undefined || b === undefined) {
    throw new Error(`Invalid bundled manifest 2-tuple for ${label}`);
  }
  return [a, b];
}

function normalizeCurve(raw: RawCurveKeyframes, label: string): CurveKeyframes {
  return raw.map((point, index) => toPair(point, `${label}[${index}]`));
}

function parseDeformKind(value: string): RigDeformKind {
  switch (value) {
    case "hair":
    case "tail":
    case "wing":
    case "cloth":
    case "knee":
    case "elbow":
      return value;
    default:
      throw new Error(`Unknown bundled rig deform kind: ${value}`);
  }
}

function isRigExpressionKey(value: string): value is RigExpressionKey {
  switch (value) {
    case "blink":
    case "sleep":
    case "happy":
    case "alert":
    case "focused":
      return true;
    default:
      return false;
  }
}

function isRigArmVariantKey(value: string): value is RigArmVariantKey {
  switch (value) {
    case "backArmNear":
    case "backArmFar":
    case "openArmNear":
    case "raisedArmNear":
    case "raisedArmFar":
    case "raisedBackArmNear":
    case "raisedBackArmFar":
    case "mouthArm":
    case "sipArm":
    case "holdArm":
      return true;
    default:
      return false;
  }
}

function parseTileKind(value: string): TileKind {
  switch (value) {
    case "floor":
    case "rug":
    case "wall":
      return value;
    default:
      throw new Error(`Unknown bundled tile kind: ${value}`);
  }
}

function parseWallSide(value: string): WallSide {
  switch (value) {
    case "nw":
    case "ne":
      return value;
    default:
      throw new Error(`Unknown bundled wall side: ${value}`);
  }
}

function parseDirection(value: string): FurnitureDirection {
  switch (value) {
    case "SE":
    case "SW":
    case "NW":
    case "NE":
      return value;
    default:
      throw new Error(`Unknown bundled furniture direction: ${value}`);
  }
}

function parseChairDrawOrder(value: string): ChairDrawOrder {
  switch (value) {
    case "in_front_of_character":
    case "behind_character":
      return value;
    default:
      throw new Error(`Unknown bundled chairDrawOrder: ${value}`);
  }
}

function parseItemCategory(value: string): FurnitureItemSpec["category"] {
  switch (value) {
    case "station":
    case "prop":
      return value;
    default:
      throw new Error(`Unknown bundled furniture category: ${value}`);
  }
}

function normalizeSitFacing(raw: RawSitFacing): SitFacingSpec {
  if (raw.facing !== 1 && raw.facing !== -1) {
    throw new Error(`Invalid bundled sitFacing.facing: ${raw.facing}`);
  }
  return { dir: parseDirection(raw.dir), isBack: raw.isBack, facing: raw.facing };
}

function normalizeDeform(raw: RawDeform): RigDeformSpec {
  const len = Math.hypot(raw.axis.x, raw.axis.y) || 1;
  return {
    kind: parseDeformKind(raw.kind),
    root: raw.root,
    axis: { x: raw.axis.x / len, y: raw.axis.y / len },
    segments: raw.segments,
    stiffness: raw.stiffness ?? 0,
    weightPower: raw.weightPower ?? 1,
    blend: raw.blend ?? 0.12,
    band: raw.band ?? null,
  };
}

function normalizeView(raw: RawView): RigViewSpec {
  const parts: Record<string, RigPartSpec> = {};
  for (const [key, p] of Object.entries(raw.parts)) {
    let ref = p.parent;
    while (!isRigBone(ref)) ref = raw.parts[ref]?.parent ?? "torso";
    const socketed = !isRigBone(p.parent);
    parts[key] = {
      file: p.file,
      leftFile: p.leftFile ?? null,
      width: p.width,
      height: p.height,
      parent: ref,
      parentPart: socketed ? p.parent : null,
      socket: socketed ? (p.socket ?? null) : null,
      followRotation: p.followRotation ?? 1,
      scale: p.scale,
      pivot: p.pivot,
      offset: p.offset,
      farTint: p.farTint ?? false,
      hideWhenWalkWeightGt: p.hideWhenWalkWeightGt ?? null,
      restDeg: p.restDeg ?? null,
      restBendDeg: p.restBendDeg ?? null,
      workDeg: p.workDeg ?? null,
      deform: p.deform ? normalizeDeform(p.deform) : null,
    };
  }
  return { zOrder: raw.zOrder.filter((key) => key in parts), parts };
}

function normalizeRigManifest(raw: RawRigJson): RigManifest {
  const characters: Record<string, RigCharacterSpec> = {};
  for (const [key, c] of Object.entries(raw.characters)) {
    const expressions: Partial<Record<RigExpressionKey, RigExpressionOverlaySpec>> = {};
    for (const [ek, e] of Object.entries(c.expressions ?? {})) {
      if (!e) continue;
      if (!isRigExpressionKey(ek)) throw new Error(`Unknown bundled rig expression key: ${ek}`);
      expressions[ek] = {
        src: e.src,
        rect: e.rect,
        leftSrc: e.leftSrc ?? null,
        leftRect: e.leftRect ?? null,
        offset: e.offset ?? { x: 0, y: 0 },
      };
    }
    const armVariants: Partial<Record<RigArmVariantKey, RigArmVariantSpec>> = {};
    for (const [ak, v] of Object.entries(c.armVariants ?? {})) {
      if (!v) continue;
      if (!isRigArmVariantKey(ak)) throw new Error(`Unknown bundled rig arm variant key: ${ak}`);
      armVariants[ak] = {
        file: v.file,
        width: v.width,
        height: v.height,
        pivot: v.pivot,
        scale: v.scale ?? null,
        raiseDeg: v.raiseDeg ?? null,
        offset: v.offset ?? null,
        hand: v.hand ?? null,
        frontFrom: v.frontFrom ?? null,
        inFront: v.inFront === true,
      };
    }
    const h = c.heterochromia;
    const expressionMap: RigExpressionMap = expressions;
    const armVariantMap: RigArmVariantMap = armVariants;
    characters[key] = {
      ...c,
      heterochromia: {
        enabled: h.enabled,
        swapHeadKeyWhenFacingLeft: h.swapHeadKeyWhenFacingLeft ?? h.enabled,
        rightFacingHeadKey: h.rightFacingHeadKey ?? null,
        leftFacingHeadKey: h.leftFacingHeadKey ?? null,
        viewerLeftIris: h.viewerLeftIris ?? null,
        viewerRightIris: h.viewerRightIris ?? null,
      },
      front: normalizeView(c.front),
      back: normalizeView(c.back),
      expressions: expressionMap,
      armVariants: armVariantMap,
    };
  }
  const kinematics: RigKinematics = {
    ...raw.kinematics,
    walkCurves: {
      pyCurve: normalizeCurve(raw.kinematics.walkCurves.pyCurve, "walkCurves.pyCurve"),
      squashCurve: normalizeCurve(raw.kinematics.walkCurves.squashCurve, "walkCurves.squashCurve"),
      legCurveDeg: normalizeCurve(raw.kinematics.walkCurves.legCurveDeg, "walkCurves.legCurveDeg"),
    },
  };
  return { ...raw, kinematics, characters };
}

function normalizeLayer(raw: RawLayer): FurnitureLayerSpec {
  return {
    ...(typeof raw.seatBaseFile === "string" ? { seatBaseFile: raw.seatBaseFile } : {}),
    file: raw.file,
    width: raw.width,
    height: raw.height,
    verticalStrips:
      raw.verticalStrips && raw.verticalStrips.length > 0
        ? raw.verticalStrips
        : [{ stripIndex: 0, x: 0, y: 0, width: raw.width, height: raw.height, tileAnchor: { dx: 0, dz: 0 }, depthBias: 0 }],
    pivot: raw.pivot,
    offset: raw.offset ?? { dx: 0, dy: 0 },
    depthOffset: raw.depthOffset ?? 0,
  };
}

function normalizeRotation(raw: RawRotation): FurnitureRotationSpec {
  return {
    dir: parseDirection(raw.dir),
    flipX: raw.flipX,
    footprint: raw.footprint,
    frontLayer: normalizeLayer(raw.frontLayer),
    backLayer: raw.backLayer ? normalizeLayer(raw.backLayer) : null,
    chairDrawOrder: raw.chairDrawOrder ? parseChairDrawOrder(raw.chairDrawOrder) : null,
    seatAnchorGrid: raw.seatAnchorGrid ?? null,
    sitOffsetPx: raw.sitOffsetPx ?? null,
    sitFacing: raw.sitFacing ? normalizeSitFacing(raw.sitFacing) : null,
  };
}

function normalizeFurnitureManifest(raw: RawFurnitureJson): FurnitureManifest {
  const tiles: Record<string, TileSpec> = {};
  for (const [key, t] of Object.entries(raw.tiles)) {
    tiles[key] = {
      ...t,
      kind: parseTileKind(t.kind),
      side: t.side ? parseWallSide(t.side) : null,
      size: toPair(t.size, `tiles.${key}.size`),
      verticalStrips: t.verticalStrips ?? [],
    };
  }
  const items: Record<string, FurnitureItemSpec> = {};
  for (const [key, it] of Object.entries(raw.items)) {
    const rotations = it.rotations
      ? {
          "0": normalizeRotation(it.rotations["0"]),
          "1": normalizeRotation(it.rotations["1"]),
          "2": normalizeRotation(it.rotations["2"]),
          "3": normalizeRotation(it.rotations["3"]),
        }
      : null;
    items[key] = {
      id: it.id,
      name: it.name,
      category: parseItemCategory(it.category),
      stationKind: it.stationKind ?? null,
      footprint: it.footprint,
      footprintsByRotation: it.footprintsByRotation,
      layers: {
        back: it.layers.back ? normalizeLayer(it.layers.back) : null,
        front: it.layers.front ? normalizeLayer(it.layers.front) : null,
      },
      shadow: { rx: it.shadow.rx, ry: it.shadow.ry, offsetY: it.shadow.offsetY ?? 0 },
      rotations,
    };
  }
  return { ...raw, tiles, items };
}

export const BUNDLED_RIGS: RigManifest = normalizeRigManifest(defaultRigsJson);

export const BUNDLED_FURNITURE_BY_THEME: Readonly<Record<GuildTheme, FurnitureManifest>> = {
  fantasy: normalizeFurnitureManifest(defaultFurnitureJson),
  modern: normalizeFurnitureManifest(modernFurnitureJson),
  cyberpunk: normalizeFurnitureManifest(cyberpunkFurnitureJson),
};

export function getFurnitureManifest(theme: GuildTheme = DEFAULT_GUILD_THEME): FurnitureManifest {
  return BUNDLED_FURNITURE_BY_THEME[theme];
}
