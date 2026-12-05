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
  ChairDrawOrder,
  CurveKeyframes,
  FootprintSpec,
  FurnitureDirection,
  FurnitureItemSpec,
  FurnitureLayerSpec,
  FurnitureManifest,
  FurnitureProjection,
  FurnitureRotationSpec,
  HeterochromiaSpec,
  IrisSpec,
  LayerName,
  LayerOrderMap,
  PackAssetEntry,
  PackManifest,
  RigArmVariantKey,
  RigArmVariantMap,
  RigArmVariantSpec,
  RigCupSpec,
  RigBone,
  RigCharacterSpec,
  RigDeformKind,
  RigDeformSpec,
  RigDragSpec,
  RigExpressionKey,
  RigExpressionMap,
  RigExpressionOverlaySpec,
  RigGestureKind,
  RigKinematics,
  RigManifest,
  RigPartSpec,
  RigPersonalitySpec,
  RigRect,
  RigViewSpec,
  RotationKey,
  SeatAnchorSpec,
  SeatLayerSpec,
  SeatedAdjustment,
  SitFacingSpec,
  SpringSpec,
  TileAnchorOffset,
  TileKind,
  TileSpec,
  Vec2,
  VerticalStrip,
  WallSide,
} from "./types";

export const ROTATION_KEYS: readonly RotationKey[] = ["0", "1", "2", "3"];
const LAYER_NAMES = Object.keys(DEFAULT_LAYER_ORDER) as LayerName[];
const MAX_FOOTPRINT_SPAN = 32;
const MAX_ASSET_DIMENSION = 8192;
const MAX_TILE_ANCHOR_OFFSET = 32;
const MAX_STRIP_INDEX = 1024;

function expectBoundedInt(value: unknown, path: string, min: number, max: number): number {
  const n = expectNumber(value, path);
  if (!Number.isInteger(n) || n < min || n > max) {
    throw new Error(`Expected integer in [${min}, ${max}] at "${path}", got ${n}`);
  }
  return n;
}

function expectBoundedNumber(value: unknown, path: string, min: number, max: number): number {
  const n = expectNumber(value, path);
  if (n < min || n > max) {
    throw new Error(`Expected number in [${min}, ${max}] at "${path}", got ${n}`);
  }
  return n;
}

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

function isRigBone(value: string): value is RigBone {
  return value === "pelvis" || value === "torso" || value === "neck";
}

const DEFORM_KINDS: readonly RigDeformKind[] = ["hair", "tail", "wing", "cloth", "knee", "elbow"];
const MAX_DEFORM_SEGMENTS = 32;

function rigDeform(value: unknown, path: string): RigDeformSpec {
  const r = expectRecord(value, path);
  const kindRaw = expectString(r.kind, `${path}.kind`);
  const kind = DEFORM_KINDS.find((k) => k === kindRaw);
  if (!kind) throw new Error(`Unknown deform kind "${kindRaw}" at "${path}.kind"`);
  const root = vec2(r.root, `${path}.root`);
  const axisRaw = vec2(r.axis, `${path}.axis`);
  const len = Math.hypot(axisRaw.x, axisRaw.y);
  if (len < 1e-6) throw new Error(`Deform axis at "${path}.axis" must be non-zero`);
  const seg = expectRecord(r.segments, `${path}.segments`);
  const band = nullable(r.band, `${path}.band`, (inner, innerPath) => {
    const b = expectRecord(inner, innerPath);
    const from = expectBoundedNumber(b.from, `${innerPath}.from`, 0, 1);
    const to = expectBoundedNumber(b.to, `${innerPath}.to`, 0, 1);
    if (to <= from) throw new Error(`Deform band at "${innerPath}" needs from < to`);
    return { from, to };
  });
  return {
    kind,
    root: { x: expectBoundedNumber(root.x, `${path}.root.x`, -0.5, 1.5), y: expectBoundedNumber(root.y, `${path}.root.y`, -0.5, 1.5) },
    axis: { x: axisRaw.x / len, y: axisRaw.y / len },
    segments: {
      x: expectBoundedInt(seg.x, `${path}.segments.x`, 1, MAX_DEFORM_SEGMENTS),
      y: expectBoundedInt(seg.y, `${path}.segments.y`, 1, MAX_DEFORM_SEGMENTS),
    },
    stiffness: r.stiffness === undefined ? 0 : expectBoundedNumber(r.stiffness, `${path}.stiffness`, 0, 1),
    weightPower: r.weightPower === undefined ? 1 : expectBoundedNumber(r.weightPower, `${path}.weightPower`, 0.1, 8),
    blend: r.blend === undefined ? 0.12 : expectBoundedNumber(r.blend, `${path}.blend`, 0.01, 1),
    band,
  };
}

/** Raw part parent: a bone name, or (resolved by `rigView`) another part of the same view. */
interface RawRigPart {
  spec: RigPartSpec;
  parentRef: string;
}

function rigPart(value: unknown, path: string): RawRigPart {
  const r = expectRecord(value, path);
  const parentRef = expectString(r.parent, `${path}.parent`);
  const bone = isRigBone(parentRef) ? parentRef : null;
  const socket = nullable(r.socket, `${path}.socket`, vec2);
  if (!bone && !socket) throw new Error(`Part parented to "${parentRef}" at "${path}" needs a socket`);
  return {
    parentRef,
    spec: {
      file: expectString(r.file, `${path}.file`),
      leftFile: optionalString(r.leftFile, `${path}.leftFile`),
      width: expectBoundedInt(r.width, `${path}.width`, 1, MAX_ASSET_DIMENSION),
      height: expectBoundedInt(r.height, `${path}.height`, 1, MAX_ASSET_DIMENSION),
      parent: bone ?? "torso",
      parentPart: bone ? null : parentRef,
      socket: bone ? null : socket,
      followRotation: r.followRotation === undefined ? 1 : expectBoundedNumber(r.followRotation, `${path}.followRotation`, 0, 1),
      scale: expectNumber(r.scale, `${path}.scale`),
      pivot: vec2(r.pivot, `${path}.pivot`),
      offset: vec2(r.offset, `${path}.offset`),
      farTint: optionalBoolean(r.farTint, `${path}.farTint`, false),
      hideWhenWalkWeightGt: nullable(r.hideWhenWalkWeightGt, `${path}.hideWhenWalkWeightGt`, expectNumber),
      restDeg: nullable(r.restDeg, `${path}.restDeg`, (v, p) => expectBoundedNumber(v, p, -90, 90)),
      restBendDeg: nullable(r.restBendDeg, `${path}.restBendDeg`, (v, p) => expectBoundedNumber(v, p, -60, 60)),
      workDeg: nullable(r.workDeg, `${path}.workDeg`, (v, p) => expectBoundedNumber(v, p, -10, 60)),
      deform: nullable(r.deform, `${path}.deform`, rigDeform),
    },
  };
}

function rigView(value: unknown, path: string): RigViewSpec {
  const r = expectRecord(value, path);
  const raw = expectRecordOf(r.parts, `${path}.parts`, rigPart);
  const parts: Record<string, RigPartSpec> = {};
  for (const [key, entry] of Object.entries(raw)) {
    // Socketed parts inherit the skeleton bone of their parent chain (cycles and unknown parents throw).
    let ref = entry.parentRef;
    const seen = new Set<string>([key]);
    while (!isRigBone(ref)) {
      const parent = raw[ref];
      if (!parent) throw new Error(`Unknown parent part "${ref}" at "${path}.parts.${key}.parent"`);
      if (seen.has(ref)) throw new Error(`Parent cycle through "${ref}" at "${path}.parts.${key}.parent"`);
      seen.add(ref);
      ref = parent.parentRef;
    }
    parts[key] = { ...entry.spec, parent: ref };
  }
  const zOrder = expectArray(r.zOrder, `${path}.zOrder`, expectString).filter((key) => key in parts);
  return { zOrder, parts };
}

const GESTURE_KINDS: readonly RigGestureKind[] = ["glance", "stretch", "weightShift", "tailFlick", "yawn"];

/** Neutral personality (also the fallback for every missing `personality` field). */
export const DEFAULT_RIG_PERSONALITY: RigPersonalitySpec = Object.freeze({
  tempo: 1,
  breathScale: 1,
  bounce: 1,
  typingRate: 1,
  tailWaveHz: 0.55,
  tailWaveDeg: 6,
  tailWaveK: 1,
  tailMass: 1,
  headTiltDeg: 1.5,
  pageTurnS: 3.2,
  gestureEveryS: 8,
  wingStretchEveryS: 0,
  postureDeg: 0,
  gestures: Object.freeze({ glance: 3, stretch: 1, weightShift: 2, tailFlick: 1.5, yawn: 0.6 }),
});

function personality(value: unknown, path: string): RigPersonalitySpec {
  if (value === undefined || value === null) return DEFAULT_RIG_PERSONALITY;
  const r = expectRecord(value, path);
  const d = DEFAULT_RIG_PERSONALITY;
  const num = (key: keyof Omit<RigPersonalitySpec, "gestures">, min: number, max: number): number =>
    r[key] === undefined ? d[key] : expectBoundedNumber(r[key], `${path}.${key}`, min, max);
  const g: JsonRecord = r.gestures === undefined ? {} : expectRecord(r.gestures, `${path}.gestures`);
  const gestures = {} as Record<RigGestureKind, number>;
  for (const kind of GESTURE_KINDS) {
    gestures[kind] = g[kind] === undefined ? d.gestures[kind] : expectBoundedNumber(g[kind], `${path}.gestures.${kind}`, 0, 100);
  }
  return {
    tempo: num("tempo", 0.25, 4),
    breathScale: num("breathScale", 0.25, 4),
    bounce: num("bounce", 0, 4),
    typingRate: num("typingRate", 0.25, 4),
    tailWaveHz: num("tailWaveHz", 0, 6),
    tailWaveDeg: num("tailWaveDeg", 0, 45),
    tailWaveK: num("tailWaveK", 0, 4),
    tailMass: num("tailMass", 0.25, 8),
    headTiltDeg: num("headTiltDeg", 0, 20),
    pageTurnS: num("pageTurnS", 0.5, 30),
    gestureEveryS: num("gestureEveryS", 1, 120),
    wingStretchEveryS: num("wingStretchEveryS", 0, 600),
    postureDeg: num("postureDeg", -15, 15),
    gestures,
  };
}

const EXPRESSION_KEYS: readonly RigExpressionKey[] = ["blink", "sleep", "happy", "alert", "focused"];

function rigRect(value: unknown, path: string): RigRect {
  const r = expectRecord(value, path);
  return {
    x: expectBoundedNumber(r.x, `${path}.x`, -MAX_ASSET_DIMENSION, MAX_ASSET_DIMENSION),
    y: expectBoundedNumber(r.y, `${path}.y`, -MAX_ASSET_DIMENSION, MAX_ASSET_DIMENSION),
    w: expectBoundedNumber(r.w, `${path}.w`, 1, MAX_ASSET_DIMENSION),
    h: expectBoundedNumber(r.h, `${path}.h`, 1, MAX_ASSET_DIMENSION),
  };
}

function expressions(value: unknown, path: string): RigExpressionMap {
  if (value === undefined || value === null) return {};
  const r = expectRecord(value, path);
  const out: Partial<Record<RigExpressionKey, RigExpressionOverlaySpec>> = {};
  for (const key of EXPRESSION_KEYS) {
    const entry = r[key];
    if (entry === undefined || entry === null) continue;
    const e = expectRecord(entry, `${path}.${key}`);
    out[key] = {
      src: expectString(e.src, `${path}.${key}.src`),
      rect: rigRect(e.rect, `${path}.${key}.rect`),
      leftSrc: optionalString(e.leftSrc, `${path}.${key}.leftSrc`),
      leftRect: nullable(e.leftRect, `${path}.${key}.leftRect`, rigRect),
      offset: e.offset === undefined ? { x: 0, y: 0 } : vec2(e.offset, `${path}.${key}.offset`),
    };
  }
  return out;
}

const ARM_VARIANT_KEYS: readonly RigArmVariantKey[] = [
  "backArmNear",
  "backArmFar",
  "openArmNear",
  "raisedArmNear",
  "raisedArmFar",
  "raisedBackArmNear",
  "raisedBackArmFar",
  "mouthArm",
  "sipArm",
  "holdArm",
];

/** Allowed raise angles: forward only for the open palm, around straight up for overhead art, near the drawn pose for the cup arms. */
const RAISE_DEG_BOUNDS: Readonly<Partial<Record<RigArmVariantKey, readonly [number, number]>>> = {
  raisedArmNear: [-75, 30],
  raisedArmFar: [-30, 75],
  raisedBackArmNear: [-30, 75],
  raisedBackArmFar: [-75, 30],
  mouthArm: [-75, 20],
  sipArm: [-75, 20],
  holdArm: [-30, 30],
};

function armVariants(value: unknown, path: string): RigArmVariantMap {
  if (value === undefined || value === null) return {};
  const r = expectRecord(value, path);
  const out: Partial<Record<RigArmVariantKey, RigArmVariantSpec>> = {};
  for (const key of ARM_VARIANT_KEYS) {
    const entry = r[key];
    if (entry === undefined || entry === null) continue;
    const e = expectRecord(entry, `${path}.${key}`);
    out[key] = {
      file: expectString(e.file, `${path}.${key}.file`),
      width: expectBoundedInt(e.width, `${path}.${key}.width`, 1, MAX_ASSET_DIMENSION),
      height: expectBoundedInt(e.height, `${path}.${key}.height`, 1, MAX_ASSET_DIMENSION),
      pivot: vec2(e.pivot, `${path}.${key}.pivot`),
      scale: nullable(e.scale, `${path}.${key}.scale`, (v, p) => expectBoundedNumber(v, p, 0.05, 10)),
      raiseDeg: nullable(e.raiseDeg, `${path}.${key}.raiseDeg`, (v, p) => {
        const [min, max] = RAISE_DEG_BOUNDS[key] ?? [-75, -10];
        return expectBoundedNumber(v, p, min, max);
      }),
      offset: nullable(e.offset, `${path}.${key}.offset`, vec2),
      hand: nullable(e.hand, `${path}.${key}.hand`, vec2),
      frontFrom: nullable(e.frontFrom, `${path}.${key}.frontFrom`, (v, p) => expectBoundedNumber(v, p, 0, 1)),
      inFront: e.inFront === true,
    };
  }
  return out;
}

function rigCup(value: unknown, path: string): RigCupSpec {
  const r = expectRecord(value, path);
  return {
    file: expectString(r.file, `${path}.file`),
    width: expectBoundedInt(r.width, `${path}.width`, 1, MAX_ASSET_DIMENSION),
    height: expectBoundedInt(r.height, `${path}.height`, 1, MAX_ASSET_DIMENSION),
    scale: expectBoundedNumber(r.scale, `${path}.scale`, 0.05, 10),
    grip: vec2(r.grip, `${path}.grip`),
    fist: vec2(r.fist, `${path}.fist`),
  };
}

function rigDrag(value: unknown, path: string): RigDragSpec {
  const r = expectRecord(value, path);
  return {
    file: expectString(r.file, `${path}.file`),
    width: expectBoundedInt(r.width, `${path}.width`, 1, MAX_ASSET_DIMENSION),
    height: expectBoundedInt(r.height, `${path}.height`, 1, MAX_ASSET_DIMENSION),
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
    personality: personality(r.personality, `${path}.personality`),
    expressions: expressions(r.expressions, `${path}.expressions`),
    armVariants: armVariants(r.armVariants, `${path}.armVariants`),
    cup: nullable(r.cup, `${path}.cup`, rigCup),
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
    kneeFoldDeg: r.kneeFoldDeg === undefined ? 0 : expectBoundedNumber(r.kneeFoldDeg, `${path}.kneeFoldDeg`, -150, 150),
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

function gridOffset(value: unknown, path: string): TileAnchorOffset {
  const r = expectRecord(value, path);
  return {
    dx: expectBoundedNumber(r.dx, `${path}.dx`, -MAX_TILE_ANCHOR_OFFSET, MAX_TILE_ANCHOR_OFFSET),
    dz: expectBoundedNumber(r.dz, `${path}.dz`, -MAX_TILE_ANCHOR_OFFSET, MAX_TILE_ANCHOR_OFFSET),
  };
}

function tileAnchorIntOffset(value: unknown, path: string): TileAnchorOffset {
  const r = expectRecord(value, path);
  return {
    dx: expectBoundedInt(r.dx, `${path}.dx`, -MAX_TILE_ANCHOR_OFFSET, MAX_TILE_ANCHOR_OFFSET),
    dz: expectBoundedInt(r.dz, `${path}.dz`, -MAX_TILE_ANCHOR_OFFSET, MAX_TILE_ANCHOR_OFFSET),
  };
}

function pixelOffset(value: unknown, path: string): { dx: number; dy: number } {
  const r = expectRecord(value, path);
  return { dx: optionalNumber(r.dx, `${path}.dx`, 0), dy: optionalNumber(r.dy, `${path}.dy`, 0) };
}

function strip(value: unknown, path: string, maxWidth: number, maxHeight: number): VerticalStrip {
  const r = expectRecord(value, path);
  const x = expectBoundedInt(r.x, `${path}.x`, 0, maxWidth - 1);
  const y = expectBoundedInt(r.y, `${path}.y`, 0, maxHeight - 1);
  const width = expectBoundedInt(r.width, `${path}.width`, 1, maxWidth - x);
  const height = expectBoundedInt(r.height, `${path}.height`, 1, maxHeight - y);
  return {
    stripIndex: expectBoundedInt(r.stripIndex, `${path}.stripIndex`, 0, MAX_STRIP_INDEX),
    x,
    y,
    width,
    height,
    tileAnchor: tileAnchorIntOffset(r.tileAnchor, `${path}.tileAnchor`),
    depthBias: optionalNumber(r.depthBias, `${path}.depthBias`, 0),
  };
}

function strips(value: unknown, path: string, maxWidth: number, maxHeight: number): VerticalStrip[] {
  return value === undefined || value === null
    ? []
    : expectArray(value, path, (entry, entryPath) => strip(entry, entryPath, maxWidth, maxHeight));
}

function footprint(value: unknown, path: string): FootprintSpec {
  const r = expectRecord(value, path);
  return {
    w: expectBoundedInt(r.w, `${path}.w`, 1, MAX_FOOTPRINT_SPAN),
    h: expectBoundedInt(r.h, `${path}.h`, 1, MAX_FOOTPRINT_SPAN),
  };
}

function assertRotationFootprint(actual: FootprintSpec, base: FootprintSpec, rotKey: RotationKey, path: string): void {
  const expected = rotKey === "0" || rotKey === "2" ? base : { w: base.h, h: base.w };
  if (actual.w !== expected.w || actual.h !== expected.h) {
    throw new Error(
      `Footprint mismatch at "${path}": expected ${expected.w}x${expected.h} for rot "${rotKey}", got ${actual.w}x${actual.h}`,
    );
  }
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
  const rawSize = expectPair(r.size, `${path}.size`);
  const size: [number, number] = [
    expectBoundedInt(rawSize[0], `${path}.size[0]`, 1, MAX_ASSET_DIMENSION),
    expectBoundedInt(rawSize[1], `${path}.size[1]`, 1, MAX_ASSET_DIMENSION),
  ];
  return {
    id: optionalString(r.id, `${path}.id`) ?? key,
    name: optionalString(r.name, `${path}.name`) ?? key,
    kind: tileKind(r.kind, `${path}.kind`),
    side: wallSide(r.side, `${path}.side`),
    file: expectString(r.file, `${path}.file`),
    size,
    footprint: footprint(r.footprint, `${path}.footprint`),
    anchor: { px: expectNumber(anchor.px, `${path}.anchor.px`), py: expectNumber(anchor.py, `${path}.anchor.py`) },
    verticalStrips: strips(r.verticalStrips, `${path}.verticalStrips`, size[0], size[1]),
  };
}

function furnitureLayer(value: unknown, path: string): FurnitureLayerSpec {
  const r = expectRecord(value, path);
  const pivot = expectRecord(r.pivot, `${path}.pivot`);
  const width = expectBoundedInt(r.width, `${path}.width`, 1, MAX_ASSET_DIMENSION);
  const height = expectBoundedInt(r.height, `${path}.height`, 1, MAX_ASSET_DIMENSION);
  const decodedStrips = strips(r.verticalStrips, `${path}.verticalStrips`, width, height);
  return {
    ...(r.seatBaseFile === undefined ? {} : { seatBaseFile: expectString(r.seatBaseFile, `${path}.seatBaseFile`) }),
    file: expectString(r.file, `${path}.file`),
    width,
    height,
    verticalStrips:
      decodedStrips.length > 0
        ? decodedStrips
        : [{ stripIndex: 0, x: 0, y: 0, width, height, tileAnchor: { dx: 0, dz: 0 }, depthBias: 0 }],
    pivot: { px: expectNumber(pivot.px, `${path}.pivot.px`), py: expectNumber(pivot.py, `${path}.pivot.py`) },
    offset: r.offset === undefined ? { dx: 0, dy: 0 } : pixelOffset(r.offset, `${path}.offset`),
    depthOffset: optionalNumber(r.depthOffset, `${path}.depthOffset`, 0),
  };
}

function facingSign(value: unknown, path: string): 1 | -1 {
  return expectNumber(value, path) < 0 ? -1 : 1;
}

function seatAnchor(value: unknown, path: string): SeatAnchorSpec {
  const r = expectRecord(value, path);
  return {
    dx: expectNumber(r.dx, `${path}.dx`),
    dz: expectNumber(r.dz, `${path}.dz`),
    isBack: expectBoolean(r.isBack, `${path}.isBack`),
    facing: facingSign(r.facing, `${path}.facing`),
  };
}

function seatLayer(value: unknown, path: string): SeatLayerSpec {
  const r = expectRecord(value, path);
  return {
    anchorByRotation: byRotation(r.anchorByRotation, `${path}.anchorByRotation`, seatAnchor),
    sitOffsetPx: r.sitOffsetPx === undefined ? { dx: 0, dy: 0 } : pixelOffset(r.sitOffsetPx, `${path}.sitOffsetPx`),
  };
}

function direction(value: unknown, path: string): FurnitureDirection {
  const dir = expectString(value, path);
  if (dir === "SE" || dir === "SW" || dir === "NW" || dir === "NE") return dir;
  throw new Error(`Unknown furniture direction "${dir}" at "${path}"`);
}

function chairDrawOrder(value: unknown, path: string): ChairDrawOrder | null {
  const order = optionalString(value, path);
  if (order === null || order === "in_front_of_character" || order === "behind_character") return order;
  throw new Error(`Unknown chair draw order "${order}" at "${path}"`);
}

function sitFacing(value: unknown, path: string): SitFacingSpec {
  const r = expectRecord(value, path);
  return {
    dir: direction(r.dir, `${path}.dir`),
    isBack: expectBoolean(r.isBack, `${path}.isBack`),
    facing: facingSign(r.facing, `${path}.facing`),
  };
}

function rotationSpec(value: unknown, path: string): FurnitureRotationSpec {
  const r = expectRecord(value, path);
  return {
    dir: direction(r.dir, `${path}.dir`),
    flipX: expectBoolean(r.flipX, `${path}.flipX`),
    footprint: footprint(r.footprint, `${path}.footprint`),
    frontLayer: furnitureLayer(r.frontLayer, `${path}.frontLayer`),
    backLayer: nullable(r.backLayer, `${path}.backLayer`, furnitureLayer),
    chairDrawOrder: chairDrawOrder(r.chairDrawOrder, `${path}.chairDrawOrder`),
    seatAnchorGrid: nullable(r.seatAnchorGrid, `${path}.seatAnchorGrid`, gridOffset),
    sitOffsetPx: nullable(r.sitOffsetPx, `${path}.sitOffsetPx`, pixelOffset),
    sitFacing: nullable(r.sitFacing, `${path}.sitFacing`, sitFacing),
  };
}

function item(value: unknown, path: string, key: string): FurnitureItemSpec {
  const r = expectRecord(value, path);
  const layers = expectRecord(r.layers, `${path}.layers`);
  const shadow = expectRecord(r.shadow, `${path}.shadow`);
  const baseFootprint = footprint(r.footprint, `${path}.footprint`);
  const category = expectString(r.category, `${path}.category`);
  const footprintsByRotation =
    r.footprintsByRotation === undefined
      ? {
          "0": baseFootprint,
          "1": { w: baseFootprint.h, h: baseFootprint.w },
          "2": baseFootprint,
          "3": { w: baseFootprint.h, h: baseFootprint.w },
        }
      : byRotation(r.footprintsByRotation, `${path}.footprintsByRotation`, footprint);
  for (const rotKey of ROTATION_KEYS) {
    assertRotationFootprint(footprintsByRotation[rotKey], baseFootprint, rotKey, `${path}.footprintsByRotation.${rotKey}`);
  }
  const rotations = nullable(r.rotations, `${path}.rotations`, (v, p) => byRotation(v, p, rotationSpec));
  if (rotations) {
    for (const rotKey of ROTATION_KEYS) {
      assertRotationFootprint(rotations[rotKey].footprint, baseFootprint, rotKey, `${path}.rotations.${rotKey}.footprint`);
    }
  }
  return {
    id: optionalString(r.id, `${path}.id`) ?? key,
    name: optionalString(r.name, `${path}.name`) ?? key,
    category: category === "station" ? "station" : "prop",
    stationKind: optionalString(r.stationKind, `${path}.stationKind`),
    footprint: baseFootprint,
    footprintsByRotation,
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
    rotations,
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
    width: expectBoundedInt(r.width, `${path}.width`, 1, MAX_ASSET_DIMENSION),
    height: expectBoundedInt(r.height, `${path}.height`, 1, MAX_ASSET_DIMENSION),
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
      rigs: optionalString(manifests.rigs, "manifest.manifests.rigs"),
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
