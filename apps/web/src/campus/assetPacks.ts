/**
 * Bundled static art-pack manifests (`rigs.json` and per-theme `furniture.json`).
 * Structural validation of the JSON packs lives in unit tests instead of runtime parsers.
 */
import cyberpunkFurnitureJson from "../../../../assets/pack-cyberpunk/furniture.json";
import defaultFurnitureJson from "../../../../assets/pack-default/furniture.json";
import defaultRigsJson from "../../../../assets/pack-default/rigs.json";
import modernFurnitureJson from "../../../../assets/pack-modern/furniture.json";
import { DEFAULT_GUILD_THEME } from "../ui";
import type {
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
  RigDeformSpec,
  RigExpressionKey,
  RigExpressionMap,
  RigExpressionOverlaySpec,
  RigManifest,
  RigPartSpec,
  RigViewSpec,
  RotationKey,
  TileSpec,
} from "./types";

type RawDeform = Pick<RigDeformSpec, "kind" | "root" | "axis" | "segments"> & Partial<RigDeformSpec>;
type RawPart = Pick<RigPartSpec, "file" | "width" | "height" | "scale" | "pivot" | "offset"> &
  Omit<Partial<RigPartSpec>, "parent" | "deform"> & { parent: string; deform?: RawDeform | null };
type RawView = { zOrder: readonly string[]; parts: Readonly<Record<string, RawPart>> };
type RawExpression = Pick<RigExpressionOverlaySpec, "src" | "rect"> & Partial<RigExpressionOverlaySpec>;
type RawArmVariant = Pick<RigArmVariantSpec, "file" | "width" | "height" | "pivot"> & Partial<RigArmVariantSpec>;
type RawCharacter = Omit<RigCharacterSpec, "heterochromia" | "front" | "back" | "expressions" | "armVariants"> & {
  heterochromia: Partial<HeterochromiaSpec> & { enabled: boolean };
  front: RawView;
  back: RawView;
  expressions?: Readonly<Partial<Record<RigExpressionKey, RawExpression>>>;
  armVariants?: Readonly<Partial<Record<RigArmVariantKey, RawArmVariant>>>;
};
type RawRigJson = Omit<RigManifest, "characters"> & { characters: Readonly<Record<string, RawCharacter>> };

type RawTile = Omit<TileSpec, "side" | "verticalStrips"> & Partial<Pick<TileSpec, "side" | "verticalStrips">>;
type RawLayer = Pick<FurnitureLayerSpec, "file" | "width" | "height" | "pivot"> & Partial<FurnitureLayerSpec>;
type RawRotation = Pick<FurnitureRotationSpec, "dir" | "flipX" | "footprint"> & {
  frontLayer: RawLayer;
  backLayer?: RawLayer | null;
} & Partial<Omit<FurnitureRotationSpec, "dir" | "flipX" | "footprint" | "frontLayer" | "backLayer">>;
type RawItem = Pick<FurnitureItemSpec, "id" | "name" | "category" | "footprint" | "footprintsByRotation"> & {
  stationKind?: string | null;
  layers: { back?: RawLayer | null; front?: RawLayer | null };
  shadow: { rx: number; ry: number; offsetY?: number };
  rotations?: Readonly<Record<RotationKey, RawRotation>> | null;
};
type RawFurnitureJson = Omit<FurnitureManifest, "tiles" | "items"> & {
  tiles: Readonly<Record<string, RawTile>>;
  items: Readonly<Record<string, RawItem>>;
};

function isRigBone(value: string): value is RigBone {
  return value === "pelvis" || value === "torso" || value === "neck";
}

function normalizeDeform(raw: RawDeform): RigDeformSpec {
  const len = Math.hypot(raw.axis.x, raw.axis.y) || 1;
  return {
    kind: raw.kind,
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
      expressions[ek as RigExpressionKey] = {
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
      armVariants[ak as RigArmVariantKey] = {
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
      expressions: expressions as RigExpressionMap,
      armVariants: armVariants as RigArmVariantMap,
    };
  }
  return { ...raw, characters };
}

function normalizeLayer(raw: RawLayer): FurnitureLayerSpec {
  return {
    ...(raw.seatBaseFile === undefined ? {} : { seatBaseFile: raw.seatBaseFile }),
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
    dir: raw.dir,
    flipX: raw.flipX,
    footprint: raw.footprint,
    frontLayer: normalizeLayer(raw.frontLayer),
    backLayer: raw.backLayer ? normalizeLayer(raw.backLayer) : null,
    chairDrawOrder: raw.chairDrawOrder ?? null,
    seatAnchorGrid: raw.seatAnchorGrid ?? null,
    sitOffsetPx: raw.sitOffsetPx ?? null,
    sitFacing: raw.sitFacing ?? null,
  };
}

function normalizeFurnitureManifest(raw: RawFurnitureJson): FurnitureManifest {
  const tiles: Record<string, TileSpec> = {};
  for (const [key, t] of Object.entries(raw.tiles)) {
    tiles[key] = { ...t, side: t.side ?? null, verticalStrips: t.verticalStrips ?? [] };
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
      category: it.category,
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

export const BUNDLED_RIGS: RigManifest = normalizeRigManifest(defaultRigsJson as unknown as RawRigJson);

export const BUNDLED_FURNITURE_BY_THEME: Readonly<Record<GuildTheme, FurnitureManifest>> = {
  fantasy: normalizeFurnitureManifest(defaultFurnitureJson as unknown as RawFurnitureJson),
  modern: normalizeFurnitureManifest(modernFurnitureJson as unknown as RawFurnitureJson),
  cyberpunk: normalizeFurnitureManifest(cyberpunkFurnitureJson as unknown as RawFurnitureJson),
};

export function getFurnitureManifest(theme: GuildTheme = DEFAULT_GUILD_THEME): FurnitureManifest {
  return BUNDLED_FURNITURE_BY_THEME[theme];
}
