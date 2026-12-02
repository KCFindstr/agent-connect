/**
 * Built-in defaults used only when `rigs.json` / `furniture.json` fail to load or validate.
 * They reference the same pack-relative WebP paths, so real art still loads when only the JSON is
 * broken; if the art is missing too, `AssetPackLoader` substitutes procedural textures.
 */
import defaultFurniture from "../../../../assets/pack-default/furniture.json";

import { DEFAULT_RIG_PERSONALITY, parseFurnitureManifest } from "./manifestParsers";
import { LEG_CURVE, PY_CURVE, SQ_CURVE } from "./SpringPhysics";
import type {
  FurnitureManifest,
  RigCharacterSpec,
  RigManifest,
  RigPartSpec,
  RigViewSpec,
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
  ["armFar", "armFar", "torso", 0.42, 0.36, 0.1, 15, -54, true],
  ["legFar", "legFar", "pelvis", 0.36, 0.45, 0.1, 10, -2, true],
  ["legNear", "legNear", "pelvis", 0.38, 0.45, 0.1, -10, 0, false],
  ["torso", "torso", "torso", 0.6, 0.52, 0.58, -2, 0, false],
  ["armNear", "armNear", "torso", 0.44, 0.36, 0.1, -18, -53, false],
  ["head", "head", "neck", 0.6, 0.55, 0.83, 0, 2, false],
];

const BACK_CORE: readonly PartSeed[] = [
  ["armFar", "backArmFar", "torso", 0.42, 0.46, 0.095, -17, -52, true],
  ["armNear", "backArmNear", "torso", 0.44, 0.46, 0.095, 13, -54, false],
  ["legFar", "backLeg", "pelvis", 0.36, 0.48, 0.1, 12, -2, true],
  ["legNear", "backLeg", "pelvis", 0.38, 0.48, 0.1, -10, 0, false],
  ["torso", "backTorso", "torso", 0.6, 0.5, 0.58, -2, 0, false],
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
  const back = view(family, [...BACK_CORE.slice(0, 2), ...extras.back, ...BACK_CORE.slice(2)]);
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

/** Bundle the shipped default geometry so the network fallback always matches its WebP art. */
export function createFallbackFurnitureManifest(): FurnitureManifest {
  return parseFurnitureManifest(defaultFurniture);
}
