/**
 * Hierarchical 2D cutout rig for one CrossPet (Gemini / Claude / GPT), driven by `rigs.json`,
 * standing strictly vertical in the 2.5D Guildhouse as a camera-facing sprite plane (PCR style: crisp
 * hand-drawn anime cutouts composed in real 3D, viewed through the fixed 2:1 orthographic camera).
 *
 * Bones (rig units, PoC-identical):
 *   Root(feet) → Pelvis(0, hipY + pelvisY) → Torso(0, torsoPivotY; rot; squash sx/sy)
 *     → Neck socket(neckOffset; un-squashed 1/sx, 1/sy; ±2.5px micro-bob) → backHair + head
 * Parts may also ride on another part through a `socket` (Claude's book sits in the `armNear` hand and
 * follows typing, reading and cheering, including the elbow flex; it fades out just before that hand
 * opens into the `openArmNear` wave and back in as the hand lowers).
 *
 * Every part is a textured quad on the plane receiving the full composed bone matrix (the y-down 2D
 * affine lifted into a `Matrix4`), drawn with the 2-pass alpha pair (depth cutout + edge blend) and
 * nudged toward the camera by a micro step per manifest `zOrder` layer (whole stack < 0.03 tiles),
 * so the depth buffer keeps the interleaved draw order (e.g. backHair under the legs) without any
 * z-fighting while the character as a whole sorts by its true floor position.
 *
 * Parts with a `deform` block own a subdivided mesh bent on the CPU every frame (`RigDeform`): hair
 * travelling waves, S-curve tails, wing flex, skirt-hem flutter + chest breathing, 2-bone knee folds and
 * elbow flex. Raycasts, `alphaAt` pixel tests and the AABB all read the deformed vertices.
 *
 * Materials grade every part per theme x mood and add a 2D alpha-edge rim light toward the nearest
 * lamp (`applyLighting`). Eye-patch overlays share the exact same grade but carry zero rim light. Choreography: smooth mood blends (continuous breathing phase), squash-turns,
 * anticipation + follow-through, seeded idle gestures, approval attention, drag crossfade, lounge
 * visits, per-character personality, and the blink / expression state machine driving optional
 * Phase 4 eye-patch overlays (all no-ops until those sprites exist).
 *
 * Object graph: `root` (feet, facing the camera, positioned by the owner) → `lean` (the `1 / cos 30°`
 * vertical stretch that keeps rig px 1:1 on screen) → `px` (rig px → scene units) → `body` /
 * `dragRoot` / sparkles / Zzz. `floorFx` (awaiting-approval halo) is placed on the floor by the owner.
 */
import type { DerivedAnimationState } from "@acr/shared-types";
import {
  CircleGeometry,
  Color,
  DoubleSide,
  Group,
  Mesh,
  MeshBasicMaterial,
  PlaneGeometry,
  RingGeometry,
  SRGBColorSpace,
  Sprite,
  SpriteMaterial,
  Vector3,
  type Texture,
} from "three";

import { Affine2D } from "./Affine";
import type { ArcadePlayCue } from "./arcade/arcadeMatch";
import type { AssetPackLoader } from "./AssetPackLoader";
import { CELEBRATION_DURATION_S, MENTION_HOP_DURATION_S } from "./constants";
import type { WorkStyle } from "./furnitureGeometry";
import type { CampusPalette } from "./palette";
import {
  ExpressionStateMachine,
  IdleGestureScheduler,
  SeededRandom,
  TurnTransition,
  EmotePlayer,
  type EmotionKey,
  type IdleGestureId,
  type RigEmote,
  type RigVisitKind,
} from "./RigChoreography";
import { createDeformDrive, PartDeformer, resetDeformDrive, type DeformDrive, type DeformedPoint } from "./RigDeform";
import {
  DEG,
  DragPendulum,
  SecondOrderSpring,
  TAU,
  clamp,
  evalArm,
  evalCurve,
  evalLeg,
  expSmooth,
  frac,
} from "./SpringPhysics";
import {
  createNeutralLightSample,
  type CharacterLightSample,
  type RigArmVariantSpec,
  type RigCharacterSpec,
  type RigExpressionKey,
  type RigExpressionOverlaySpec,
  type RigKinematics,
  type RigPartSpec,
  type RigPersonalitySpec,
  type RigView,
} from "./types";
import {
  characterArtMaterial,
  characterMaterials,
  createCharacterShadeUniforms,
  disposeObject3D,
  floorMaterial,
  FLOOR_ORDER,
  setTransparentSortKey,
  TRANSPARENT_BAND,
  type CharacterMaterials,
  type CharacterShadeUniforms,
} from "./world3d";

export interface RigStationPose {
  /** Fold legs into the chair pose (stations with a chair layer). */
  seatedPose: boolean;
  workStyle: WorkStyle;
}

export interface RigFrameInput {
  dt: number;
  /** Locomotion wants to walk this frame. */
  moving: boolean;
  /** Horizontal screen velocity (world px/s), driving secondary springs. */
  screenVx: number;
  /** Screen speed (world px/s), driving stride cadence. */
  screenSpeed: number;
  /** Arrived at a station (null while walking / lounging). */
  station: RigStationPose | null;
  mood: DerivedAnimationState;
  dragging: boolean;
  reduceMotion: boolean;
  /** Springs frozen (reduced motion, or sleeping off-screen). */
  freezeSprings: boolean;
  /** Lounge / decor activity after arriving at an idle stroll target (`null` / absent otherwise). */
  visit?: RigVisitKind | null;
  /** Whole-rig visibility multiplier (0..1) used for subagent spawn/despawn fade transitions. */
  visibilityAlpha?: number;
}

/** Texture lookups the rig needs (the `AssetPackLoader` subset; tests pass a stub). */
export type RigTextureSource = Pick<AssetPackLoader, "getTexture" | "utilityTexture" | "isFallback">;

export interface RigAnimatorOptions {
  /** Seed for clocks, idle gestures and blinks (defaults to the character id). */
  seed?: string;
  /** Idle gestures on/off (calibration harness renders without them). */
  idleGestures?: boolean;
  /** Keep a compact arm silhouette at mini-subagent scale. */
  compactArms?: boolean;
}

/** Live pose readout for tests and the calibration harness. */
export interface RigPoseProbe {
  breathPhase: number;
  breath: number;
  swayAmp: number;
  tailAngle: number;
  wingAngle: number;
  leanAngle: number;
  squash: number;
  turnScaleX: number;
  facing: 1 | -1;
  back: boolean;
  dragBlend: number;
  bodyVisible: boolean;
  bodyOpacity: number;
  gesture: string | null;
  emote: string | null;
  expression: Readonly<Record<RigExpressionKey, number>>;
  expressionTarget: EmotionKey | null;
  walkPhase: number;
  walkWeight: number;
  strideScale: number;
}

/**
 * Arm art shown in place of the base arm: the low open palm, overhead, bent to the mouth (an empty hand,
 * for a yawn), or holding the cup drawn in the hand: at rest (`hold`) and at the lips (`sip`).
 */
type ArmPose = "open" | "up" | "mouth" | "sip" | "hold";

function isCupArm(pose: ArmPose | null): boolean {
  return pose === "hold" || pose === "sip";
}

/**
 * Equal-power crossfade of two arm drawings at weight `w` (0 = only `from`, 1 = only `to`): where the two overlap
 * (the shoulder) the arm stays nearly solid, and each cup fades smoothly instead of popping.
 */
export function crossfade(w: number): { from: number; to: number } {
  const k = (clamp(w, 0, 1) * Math.PI) / 2;
  return { from: Math.cos(k), to: Math.sin(k) };
}

/** The drawn cup arm on screen, and the drawing at the lips crossfading in over it (weight `w`, 0..1). */
interface CupPick {
  pose: "hold" | "sip";
  next: "sip" | null;
  w: number;
}

interface ArmAlt {
  spec: RigPartSpec;
  texture: Texture;
  /** Turn of the fully raised pose (rad). */
  raise: number;
  /** Drawn over the head while it is up. */
  inFront: boolean;
}

interface PartView {
  name: string;
  /** Active spec (an arm variant may swap in). */
  spec: RigPartSpec;
  /** Base spec from the view. */
  baseSpec: RigPartSpec;
  /** Pass 1 (depth cutout) carrying the posed matrix. */
  mesh: Mesh<PlaneGeometry, MeshBasicMaterial>;
  /** Pass 2 (edge blend) child sharing the quad and the posed matrix. */
  edge: Mesh<PlaneGeometry, MeshBasicMaterial>;
  materials: CharacterMaterials;
  texture: Texture;
  leftTexture: Texture | null;
  /** Loaded arm variants of this part in this view. */
  alts: Readonly<Partial<Record<ArmPose, ArmAlt>>>;
  /** Variant on screen (`null` = base art). */
  pose: ArmPose | null;
  /** Depth (rig px toward the camera) of this part's layer in `zOrder`. */
  z: number;
  /** Subdivided CPU deformer (null = rigid shared quad). */
  deformer: PartDeformer | null;
  drive: DeformDrive;
  /** Posed affine (rig px, y-down) mapping pivot-relative texture px, written every frame. */
  posed: Affine2D;
  /** Pre-scale posed affine (rig px, y-down) for child sockets without dividing by `spec.scale`. */
  posedPreScale: Affine2D;
  /** The part's own swing about its pivot this frame (rad). */
  ownRot: number;
  /** Socket parent (resolved at build time). */
  parent: PartView | null;
  /**
   * Prop fade (0..1) multiplied into the rig opacity: a socketed prop (Claude's book) fades out before
   * its parent hand opens into the open-palm variant, since an open, waving palm cannot hold it.
   */
  propFade: number;
  /** Own edge-only switch for parts that fade independently of the rig (socketed props), else `null`. */
  ownEdgeOnly: { value: number } | null;
  /** Fade-out (0..1) of the near arm while a cup drawing crossfades in over it. */
  swapFade: number;
}

/** The part of a split arm drawing that passes over the head, and the rest of it for while it is translucent. */
interface FrontArmView {
  pose: ArmPose;
  mesh: Mesh<PlaneGeometry, MeshBasicMaterial>;
  edge: Mesh<PlaneGeometry, MeshBasicMaterial>;
  geometry: PlaneGeometry;
  /** The drawing without the front part: a translucent arm shows each pixel once, not twice where the two overlap. */
  rest: PlaneGeometry;
  /** The same front part of the cup drawing crossfading in (`null` unless this is a cup arm). */
  ghost: { mesh: Mesh<PlaneGeometry, MeshBasicMaterial>; edge: Mesh<PlaneGeometry, MeshBasicMaterial> } | null;
}

/** A drawn cup arm crossfading in over the near arm: the rest drawing as she takes the cup, the lips one as she drinks. */
interface CupGhostView {
  mesh: Mesh<PlaneGeometry, MeshBasicMaterial>;
  edge: Mesh<PlaneGeometry, MeshBasicMaterial>;
  materials: CharacterMaterials;
  edgeOnly: { value: number };
  /** Drawing shown (`null` = hidden). */
  pose: ArmPose | null;
  /** Its fade-in (0..1), before the rig opacity. */
  fade: number;
  posed: Affine2D;
  z: number;
}

interface OverlayView {
  key: RigExpressionKey;
  spec: RigExpressionOverlaySpec;
  mesh: Mesh<PlaneGeometry, MeshBasicMaterial>;
  edge: Mesh<PlaneGeometry, MeshBasicMaterial>;
  materials: CharacterMaterials;
  texture: Texture;
  leftTexture: Texture | null;
  opacity: number;
}

const BREATH_PERIOD: Readonly<Record<DerivedAnimationState, number>> = {
  idle_sleeping: 4.2,
  ready_hot: 2.1,
  running_turn: 2.6,
  awaiting_approval: 1.9,
};

const SWAY_AMP: Readonly<Record<DerivedAnimationState, number>> = {
  idle_sleeping: 0.35,
  ready_hot: 1.6,
  running_turn: 1,
  awaiting_approval: 1.25,
};

const MOOD_KEYS: readonly DerivedAnimationState[] = ["idle_sleeping", "ready_hot", "running_turn", "awaiting_approval"];
const EMOTION_ORDER: readonly EmotionKey[] = ["sleep", "happy", "alert", "focused"];

/**
 * Scene units between successive `zOrder` layers along the plane normal (resolved by the depth
 * buffer). Ten layers stay under 0.015 tiles, far below the 0.03-tile budget, so whole characters
 * sort by their floor point while their own parts never z-fight.
 */
export const RIG_LAYER_STEP_UNITS = 0.0015;
/** Landing squash length (s) after a dropped character touches down. */
const LAND_DURATION_S = 0.55;
/** Micro-crouch before a celebration jump (s). */
export const CHEER_ANTICIPATION_S = 0.16;
/** Bounds on external pointer/locomotion screen velocity & acceleration so extreme finite inputs never poison springs. */
const MAX_SCREEN_VELOCITY = 4000;
const MAX_SCREEN_ACCEL = 40_000;
/** Full-cycle foot sweep divided by `(effectiveLegLen * scale)` for `LEG_CURVE` (`+24°` to `-21°`). */
const GAIT_STRIDE_LEG_RATIO = 1.42;
/** Cadence (cycles/s) above which stride amplitude widens smoothly before climbing to `GAIT_MAX_CADENCE_HZ`. */
const GAIT_STRIDE_WIDEN_HZ = 3.2;
/** Max leg-swing multiplier when hurrying or at small subagent scale. */
const GAIT_MAX_STRIDE_SCALE = 1.35;
/** Upper safety cap on gait cadence (cycles/s). */
const GAIT_MAX_CADENCE_HZ = 5.5;
/** Cadence bounds (cycles/s) while finishing the last half-step into a neutral stop. */
const GAIT_SETTLE_MIN_HZ = 1.4;
const GAIT_SETTLE_MAX_HZ = 3.0;

/** Pick-up / put-down crossfade between the rig and the held drag sprite (s). */
export const DRAG_FADE_S = 0.16;
/** Elbow flex limit (rad). */
const ELBOW_LIMIT = 20 * DEG;
/**
 * Raised-hand drive (max of approval raise, cheer and stretch weights) above which the near arm swaps
 * to its open-palm variant. Socketed props fade out over `[OPEN_PALM_PROP_FADE_START, OPEN_PALM_SWAP]`
 * so they are fully gone the frame the palm opens, and fade back in as the hand lowers again.
 */
export const OPEN_PALM_SWAP = 0.5;
export const OPEN_PALM_PROP_FADE_START = 0.26;
/**
 * Overhead and mouth art swap in at the same drive as the open palm. The swapped-in arm starts lowered
 * by these angles (deg, forward and down) and foreshortened, then swings up and out to its full length.
 */
export const OVERHEAD_NEAR_ENTER_DEG = 78;
export const OVERHEAD_FAR_ENTER_DEG = 40;
export const MOUTH_ENTER_DEG = 34;
/** Drinking, one sip every `SIP_CYCLE_S` idle seconds at the coffee bar; the cup at the lips tips by `SIP_TIP_DEG`. */
export const SIP_TIP_DEG = 6;
export const SIP_CYCLE_S = 7.5;

/** Lift (0 at the chest, 1 at the lips) and tip of one sip, over its own 0..1 time `t`. */
export function sipMotion(t: number, raise: readonly [number, number], tip: readonly [number, number], lower: readonly [number, number]): { lift: number; tip: number } {
  return {
    lift: smoothstep(raise[0], raise[1], t) * (1 - smoothstep(lower[0], lower[1], t)),
    tip: smoothstep(tip[0], tip[0] + 0.06, t) * (1 - smoothstep(tip[1] - 0.06, tip[1], t)),
  };
}
/** A coffee-bar sip, over `SIP_CYCLE_S`: rest, lift, sip, lower, rest. */
const SIP_VISIT_TIMING = { raise: [0.5, 0.62], tip: [0.63, 0.8], lower: [0.8, 0.93] } as const;
/** The coffee emote's one sip, over its whole length. */
const SIP_EMOTE_TIMING = { raise: [0.14, 0.34], tip: [0.35, 0.62], lower: [0.62, 0.82] } as const;
/** A split raised arm (`frontFrom`) sweeps up from outside: the hanging arm swings back this far first (deg). */
export const OUTWARD_SWING_DEG = 20;
export const ARM_FORESHORTEN = 0.24;
/**
 * Raised near-hand target (deg, canvas sense: positive = clockwise on the y-down page, which carries a
 * hanging hand BACKWARD) when the `openArmNear` art has no calibrated `raiseDeg`. The arm art is a long
 * sleeve whose forearm already points forward, so a small negative turn lifts the open palm in front of
 * the chest. Larger forward turns hide the hand behind the big chibi head, and positive turns put it
 * behind the back, so every lifted pose stays between rest and `raise + RAISE_REACH_DEG`. Work, visit,
 * cheer and stretch lifts scale with the same per-art angle.
 */
export const RAISE_NEAR_DEG = -40;
/** Extra forward travel (deg) allowed past the raise angle before the hand would slip behind the head. */
export const RAISE_REACH_DEG = -22;
export const CHEER_RAISE_OFFSET_DEG = -7;
/** The cheering near palm sways 75% of the shared cheer wave (+-9 deg) so it stays clear of the face. */
export const CHEER_NEAR_SWAY = 0.75;
/** The stretching near palm reaches a little past the raise angle. */
export const STRETCH_RAISE_OFFSET_DEG = -8;
/** The yawning far arm swings back (deg), so its hand does not show beside the near elbow. */
export const YAWN_FAR_DEG = 14;
/** Relaxed back-view arm angles (deg): the hand art points forward, so a small turn hangs it at the hip. */
export const BACK_REST_NEAR_DEG = 8;
export const BACK_REST_FAR_DEG = 2;
/** Relaxed front-view arm angles (deg): the near hand hangs, the far hand shows past the skirt. */
export const NEAR_REST_DEG = 20;
export const FAR_REST_DEG = -8;
/** Eye-patch overlays sit inside the face: their feathered patch border must never catch rim light. */
export const EYE_OVERLAY_RIM_SCALE = 0;

function smoothstep(e0: number, e1: number, x: number): number {
  const t = clamp((x - e0) / (e1 - e0), 0, 1);
  return t * t * (3 - 2 * t);
}

function mix(a: number, b: number, t: number): number {
  return a + (b - a) * t;
}

function parseHex(hex: string, fallback: number): number {
  const m = /^#?([0-9a-f]{6})$/i.exec(hex.trim());
  return m?.[1] ? Number.parseInt(m[1], 16) : fallback;
}

export class RigAnimator {
  /** Feet anchor, positioned (and turned to face the camera) in world space by the owner. */
  readonly root = new Group();
  /** Vertical `1 / cos(elevation)` stretch (set once by the owner for the fixed camera). */
  readonly lean = new Group();
  /** Floor halo rings (placed under the feet in the decal pass by the owner). */
  readonly floorFx = new Group();
  /** Rig px → scene units, y-up. */
  readonly px = new Group();
  private readonly body = new Group();
  private readonly dragRoot = new Group();
  private readonly dragPivot = new Group();
  private readonly geometry = new PlaneGeometry(1, 1);
  private readonly zzz: Sprite[] = [];
  private cupGhost: CupGhostView | null = null;
  /**
   * The parts of the near arm's drawings (bent to the mouth, at the lips, overhead) that pass over the head; the rest
   * stays tucked under the hair. They share the near arm's materials.
   */
  private readonly frontArms: FrontArmView[] = [];
  /** The near arm's own quad, restored when no split drawing needs its rest geometry. */
  private armNearGeometry: PlaneGeometry | null = null;
  private readonly sparkles: Array<Mesh<PlaneGeometry, MeshBasicMaterial>> = [];
  private readonly haloRing: Mesh<RingGeometry, MeshBasicMaterial>;
  private readonly haloFill: Mesh<CircleGeometry, MeshBasicMaterial>;
  private readonly dragMesh: Mesh<PlaneGeometry, MeshBasicMaterial>;
  private readonly front: PartView[];
  private readonly back: PartView[];
  /** Parent-before-child evaluation order per view (socketed parts after their parents). */
  private readonly frontOrder: PartView[];
  private readonly backOrder: PartView[];
  private readonly overlays: OverlayView[] = [];
  /** Rig px per `zOrder` layer (`RIG_LAYER_STEP_UNITS` in the `px` group's units). */
  private readonly zStep: number;
  /** Rig px in front of the topmost part for sparkles and Zzz. */
  private get fxZ(): number {
    return this.zStep * (Math.max(this.front.length, this.back.length) + 1);
  }

  private readonly personality: RigPersonalitySpec;
  private readonly rng: SeededRandom;
  private readonly turn = new TurnTransition(1, false);
  private requestedFacing: 1 | -1 = 1;
  private requestedBack = false;
  private idleClock: number;
  private workClock: number;
  private breathPhase = 0;
  private swayAmp = SWAY_AMP.ready_hot;
  private hairPhase: number;
  private tailPhase: number;
  private clothPhase: number;
  private walkPhase = 0.8;
  private walkWeight = 0;
  private prevWalkWeight = 0;
  private readonly baseStridePx: number;
  private strideScale = 1;
  private lastWalkSpeed = 0;
  private seatWeight = 0;
  private workWeight = 0;
  private visitWeight = 0;
  /** How far the cup at the lips is tipped (0..1): the eyes close while it is. */
  private sipTip = 0;
  /** Turn (rad) of the drawn cup arm on screen toward its neighbour, set with the pose each frame. */
  private visitKind: RigVisitKind | null = null;
  private isWalking = false;
  private finishingStep = false;
  private prevScreenVx = 0;
  private workStyle: WorkStyle = "none";
  private seatedPose = false;
  private moodWeights: Record<DerivedAnimationState, number> = {
    idle_sleeping: 0,
    ready_hot: 1,
    running_turn: 0,
    awaiting_approval: 0,
  };
  /** Arcade body language while playing (`setPlayCue`). */
  private readonly playCue: ArcadePlayCue = { lean: 0, bounce: 0, flinch: 0, slump: 0 };
  /** Remaining celebration time including the anticipation crouch. */
  private celebrateT = 0;
  private prevCheerP = 0;
  private hopT = 0;
  private landT = 0;
  private landImpact = 0;
  private fallStretch = 0;
  private liftPx = 0;
  private sparkleTime = 0;
  private prevAlertPhase = 0;
  private prevWing = 0;
  private wingVel = 0;
  private dragBlend = 0;
  private wasDragging = false;
  private bodyOpacity = 1;
  private readonly hair: SecondOrderSpring;
  private readonly tail: SecondOrderSpring;
  private readonly wing: SecondOrderSpring;
  /** Impact squash / rebound (hop landings, cheer touchdowns). */
  private readonly impact = new SecondOrderSpring(4.6, 0.3);
  /** Forward lean when starting a walk and overshoot when stopping. */
  private readonly leanSpring = new SecondOrderSpring(2.2, 0.42);
  /** Drag sprite stretch-and-settle on pick-up. */
  private readonly dragStretch = new SecondOrderSpring(3.4, 0.28);
  private readonly pendulum = new DragPendulum();
  private readonly gestures: IdleGestureScheduler;
  private readonly expressions: ExpressionStateMachine;
  private readonly emotes = new EmotePlayer();
  private readonly gesturesEnabled: boolean;
  private readonly compactArms: boolean;
  /** Approval raise target (rad): the open-palm art's calibrated `raiseDeg`, else `RAISE_NEAR_DEG`. */
  /** The far arm hangs half hidden behind the body, so one-handed gestures leave it there. */
  private readonly farArmHangs: boolean;
  private readonly raiseNear: number;
  /** Furthest forward arm angle (rad) that keeps the hand in front of the head. */
  private readonly reachNear: number;
  /** Per-art scale of every forward lift, relative to `RAISE_NEAR_DEG`. */
  private readonly liftScale: number;
  private readonly hasTail: boolean;
  private readonly hasWings: boolean;
  private readonly shade: CharacterShadeUniforms;
  /** Shared edge-only switch: `0` while the whole rig crossfades (translucent single pass). */
  private readonly bodyEdgeOnly = { value: 1 };
  private readonly farSrgb: { r: number; g: number; b: number };
  private readonly farAlpha: number;
  private readonly scratchColor = new Color();
  private readonly untinted = new Color(0xffffff);
  private readonly scratchPoint: DeformedPoint = { x: 0, y: 0, angle: 0 };

  private readonly mPelvis = new Affine2D();
  private readonly mTorso = new Affine2D();
  private readonly mNeck = new Affine2D();
  private readonly mOverlay = new Affine2D();
  /** Cached un-mirrored `body`-local AABB (rig px, y-down) across every visible posed part (zero per-frame alloc). */
  private readonly bodyLocalBounds = { minX: 0, minY: 0, maxX: 0, maxY: 0, valid: false };

  /** Head-top height above the feet (rig-scaled px, positive). */
  readonly headTopPx: number;

  constructor(
    private readonly spec: RigCharacterSpec,
    private readonly kin: RigKinematics,
    private readonly loader: RigTextureSource,
    private readonly scale: number,
    private readonly palette: CampusPalette,
    private readonly pxPerUnit: number,
    options: RigAnimatorOptions = {},
  ) {
    this.personality = spec.personality;
    const seed = `${spec.id}:${options.seed ?? spec.id}`;
    this.rng = new SeededRandom(seed);
    this.idleClock = this.rng.next() * 10;
    this.workClock = this.rng.next() * 10;
    this.breathPhase = this.rng.next();
    this.hairPhase = this.rng.next() * TAU;
    this.tailPhase = this.rng.next() * TAU;
    this.clothPhase = this.rng.next() * TAU;
    this.gestures = new IdleGestureScheduler(`${seed}:gestures`, this.personality);
    this.expressions = new ExpressionStateMachine(`${seed}:eyes`);
    this.gesturesEnabled = options.idleGestures ?? true;
    this.compactArms = options.compactArms ?? false;
    this.farArmHangs = typeof spec.front.parts.armFar?.restBendDeg === "number";
    const raiseDeg = spec.armVariants.openArmNear?.raiseDeg ?? RAISE_NEAR_DEG;
    this.raiseNear = raiseDeg * DEG;
    this.reachNear = (raiseDeg + RAISE_REACH_DEG) * DEG;
    this.liftScale = raiseDeg / RAISE_NEAR_DEG;
    this.hair = new SecondOrderSpring(kin.springs.hair.freqHz, kin.springs.hair.zeta);
    // Heavier tails (GPT's dragon tail) answer with a lower, smoother spring frequency.
    this.tail = new SecondOrderSpring(kin.springs.tail.freqHz / Math.sqrt(this.personality.tailMass), kin.springs.tail.zeta);
    this.wing = new SecondOrderSpring(kin.springs.wing.freqHz, kin.springs.wing.zeta);
    this.zStep = RIG_LAYER_STEP_UNITS * pxPerUnit;
    const legPart = spec.front.parts.legNear;
    const pivotHeight = legPart ? -(spec.hipY + legPart.offset.y) : spec.legLen;
    const effectiveLegLen = pivotHeight > 10 ? Math.min(spec.legLen, pivotHeight) : spec.legLen;
    this.baseStridePx = Math.max(10, GAIT_STRIDE_LEG_RATIO * effectiveLegLen * scale);
    this.shade = createCharacterShadeUniforms();
    const farHex = parseHex(kin.farLimbTint.hex, 0x5a3e78);
    this.farSrgb = { r: ((farHex >> 16) & 0xff) / 255, g: ((farHex >> 8) & 0xff) / 255, b: (farHex & 0xff) / 255 };
    this.farAlpha = clamp(kin.farLimbTint.alpha, 0, 1);
    this.front = this.buildView("front");
    this.back = this.buildView("back");
    this.frontOrder = this.evaluationOrder(this.front);
    this.backOrder = this.evaluationOrder(this.back);
    const allParts = [...this.front, ...this.back];
    this.hasTail = allParts.some((p) => p.name === "tail");
    this.hasWings = allParts.some((p) => p.name === "wingNear" || p.name === "wingFar");
    this.buildOverlays();
    this.buildCupGhost();
    this.buildFrontArms();

    const drag = spec.drag;
    // The lifted `drag.webp` pose draws cleanly in the dedicated held-drag band above all world sprites.
    this.dragMesh = new Mesh(
      this.geometry,
      characterArtMaterial({ map: loader.getTexture(drag.file), transparent: true, depthTest: false, depthWrite: false, side: DoubleSide }),
    );
    setTransparentSortKey(this.dragMesh, TRANSPARENT_BAND.heldDrag, 0, 0);
    const dragW = drag.width * drag.scale;
    const dragH = drag.height * drag.scale;
    this.dragMesh.scale.set(dragW, dragH, 1);
    // Pivot (0.5, 0.08) of the y-down art → offset the quad so the pivot sits at the group origin.
    this.dragMesh.position.set((0.5 - drag.pivot.x) * dragW, -(0.5 - drag.pivot.y) * dragH, 0);
    this.dragPivot.add(this.dragMesh);
    this.dragRoot.add(this.dragPivot);
    this.dragRoot.scale.set(scale, scale, 1);
    this.dragRoot.visible = false;

    const zzzTexture = loader.utilityTexture("zzz");
    for (let i = 0; i < 3; i += 1) {
      const z = new Sprite(new SpriteMaterial({ map: zzzTexture, transparent: true, depthWrite: false, toneMapped: false }));
      z.raycast = () => undefined;
      z.visible = false;
      z.renderOrder = 6;
      this.zzz.push(z);
      this.px.add(z);
    }
    const sparkleTexture = loader.utilityTexture("sparkle");
    for (let i = 0; i < 8; i += 1) {
      const sparkle = new Mesh(
        this.geometry,
        new MeshBasicMaterial({ map: sparkleTexture, transparent: true, depthWrite: false, toneMapped: false, side: DoubleSide }),
      );
      sparkle.visible = false;
      sparkle.renderOrder = 6;
      sparkle.raycast = () => undefined;
      this.sparkles.push(sparkle);
      this.px.add(sparkle);
    }

    // Awaiting-approval halo lies on the floor (real 3D ring around the feet).
    const k = scale / 0.49;
    const halo = (34 * k) / pxPerUnit;
    this.haloRing = new Mesh(new RingGeometry(halo * 0.86, halo, 40), floorMaterial({ color: palette.rose, opacity: 0 }));
    this.haloFill = new Mesh(new CircleGeometry(halo * 0.78, 40), floorMaterial({ color: palette.amberHi, opacity: 0 }));
    for (const mesh of [this.haloRing, this.haloFill]) {
      mesh.rotation.x = -Math.PI / 2;
      mesh.renderOrder = FLOOR_ORDER.ring;
      mesh.visible = false;
      mesh.raycast = () => undefined;
    }
    this.haloRing.renderOrder = FLOOR_ORDER.ring + 0.5;
    this.floorFx.add(this.haloFill, this.haloRing);

    this.body.scale.set(scale, scale, 1);
    this.px.scale.setScalar(1 / pxPerUnit);
    this.px.add(this.body, this.dragRoot);
    this.lean.add(this.px);
    this.root.add(this.lean);
    const head = spec.front.parts.head;
    const neckY = spec.hipY + spec.torsoPivotY + spec.neckOffset.y;
    const headTop = head ? neckY + head.offset.y - head.pivot.y * head.height * head.scale : neckY - spec.headH;
    this.headTopPx = -headTop * scale;
    this.applyLighting(createNeutralLightSample());
    this.applyView();
  }

  get rigScale(): number {
    return this.scale;
  }

  /** Vertical lift of the body (jumps/hops) in rig-scaled px; shrinks the contact shadow. */
  get lift(): number {
    return this.liftPx;
  }

  /** Grab-point height above the feet while dragged (rig-scaled px). */
  get dragHangPx(): number {
    return -this.spec.drag.offsetY * this.scale;
  }

  /** Displayed mirror (follows `setFacing` through the squash-turn midpoint). */
  get facingSign(): 1 | -1 {
    return this.turn.facing;
  }

  /** Displayed Back-3/4 view (follows `setView` through the squash-turn midpoint). */
  get isBackView(): boolean {
    return this.turn.back;
  }

  setFacing(facing: 1 | -1): void {
    this.requestedFacing = facing;
  }

  setView(isBack: boolean): void {
    this.requestedBack = isBack;
  }

  triggerCelebration(): void {
    this.celebrateT = CELEBRATION_DURATION_S + CHEER_ANTICIPATION_S;
    this.prevCheerP = 0;
    this.sparkleTime = 0;
  }

  triggerHop(): void {
    this.hopT = MENTION_HOP_DURATION_S;
  }

  /** Perform an emote the agent asked for. */
  playEmote(emote: RigEmote): void {
    if (emote === "cheer") {
      this.emotes.cancel();
      this.triggerCelebration();
      return;
    }
    this.emotes.play(emote);
    if (emote === "sparkle") this.sparkleTime = 0;
  }

  /** Arcade body language at the machine (lean, streak bounce, flinch, slump); `null` clears it. */
  setPlayCue(cue: Readonly<ArcadePlayCue> | null): void {
    const c = this.playCue;
    c.lean = cue?.lean ?? 0;
    c.bounce = cue?.bounce ?? 0;
    c.flinch = cue?.flinch ?? 0;
    c.slump = cue?.slump ?? 0;
  }

  /** Look over toward rig-local side `side` (a nearby agent's treat). */
  glanceToward(side: 1 | -1): void {
    this.gestures.glanceToward(side);
  }

  /** Light head bob while a spoken line is on screen. */
  talkFor(seconds: number): void {
    this.emotes.talk(seconds);
  }

  /** Touch-down after a drop: squash-and-stretch scaled by the fall `impact` (0‥1). */
  triggerLand(impact: number): void {
    this.landT = LAND_DURATION_S;
    this.landImpact = clamp(impact, 0, 1);
  }

  /** Mid-air stretch while falling back to the floor after a drop (0 = grounded). */
  setFallStretch(amount: number): void {
    this.fallStretch = clamp(amount, 0, 1);
  }

  /** Live full-cycle stride distance in fixed-camera iso world px (tests / diagnostics). */
  get gaitStridePx(): number {
    return this.baseStridePx * this.strideScale;
  }

  /** Clear transient airborne stretch, landing squash, gait momentum, and drag swing (used on rollback/teleport). */
  resetTransientMotion(): void {
    this.fallStretch = 0;
    this.landT = 0;
    this.landImpact = 0;
    this.isWalking = false;
    this.finishingStep = false;
    this.walkWeight = 0;
    this.prevWalkWeight = 0;
    this.strideScale = 1;
    this.lastWalkSpeed = 0;
    this.prevScreenVx = 0;
    this.impact.reset();
    this.pendulum.reset();
  }

  /**
   * Theme x mood grade and lamp rim light for this character (call every frame before `update`;
   * zero allocation). Far limbs blend the `rigs.json` far-limb tint toward the theme shadow tint.
   */
  applyLighting(light: CharacterLightSample): void {
    const s = this.shade;
    s.uAmbient.value.set(light.ambientR, light.ambientG, light.ambientB);
    s.uSaturation.value = light.saturation;
    s.uShadowTint.value.set(light.shadowR, light.shadowG, light.shadowB);
    s.uShadowStrength.value = light.shadowStrength;
    s.uRimColor.value.set(light.rimR, light.rimG, light.rimB);
    const len = Math.hypot(light.rimDirX, light.rimDirY);
    if (len > 1e-6) s.uRimDir.value.set(light.rimDirX / len, light.rimDirY / len);
    const mixT = clamp(light.farTintMix, 0, 1);
    const alpha = clamp(this.farAlpha * (1 + 0.8 * mixT), 0, 0.6);
    const r = 1 - alpha + alpha * mix(this.farSrgb.r, light.shadowSrgbR, mixT);
    const g = 1 - alpha + alpha * mix(this.farSrgb.g, light.shadowSrgbG, mixT);
    const b = 1 - alpha + alpha * mix(this.farSrgb.b, light.shadowSrgbB, mixT);
    this.scratchColor.setRGB(r, g, b, SRGBColorSpace);
    for (const part of this.front) this.tintPart(part);
    for (const part of this.back) this.tintPart(part);
  }

  /** Screen side (+1 right, -1 left) where this character's raised near hand shows. */
  get raisedHandSide(): 1 | -1 {
    return this.turn.back === this.turn.facing < 0 ? -1 : 1;
  }

  /** Far-limb multiply (display-space `rigs.json` tint under neutral light). */
  get farLimbColor(): Color {
    return this.scratchColor;
  }

  /** Shared grade + rim uniforms (tests / harness). */
  get shadeUniforms(): CharacterShadeUniforms {
    return this.shade;
  }

  /** Active posed cutout part meshes & their live texture files for ray+alpha hit testing. */
  pickableParts(): Array<{ mesh: Mesh<PlaneGeometry, MeshBasicMaterial>; file: string }> {
    const list = this.turn.back ? this.back : this.front;
    const out: Array<{ mesh: Mesh<PlaneGeometry, MeshBasicMaterial>; file: string }> = [];
    if (!this.body.visible) return out;
    for (const part of list) {
      if (!part.mesh.visible) continue;
      out.push({ mesh: part.mesh, file: this.partFile(part) });
    }
    return out;
  }

  /** Posed affine of a part in the current view (tests / harness; `null` when absent). */
  partPose(name: string): {
    posed: Affine2D;
    ownRotation: number;
    spec: RigPartSpec;
    deformer: PartDeformer | null;
    mesh: Mesh<PlaneGeometry, MeshBasicMaterial>;
    /** Effective opacity (rig crossfade x prop fade). */
    opacity: number;
  } | null {
    const list = this.turn.back ? this.back : this.front;
    const part = list.find((p) => p.name === name);
    return part
      ? {
          posed: part.posed,
          ownRotation: part.ownRot,
          spec: part.spec,
          deformer: part.pose ? null : part.deformer,
          mesh: part.mesh,
          opacity: this.bodyOpacity * part.propFade * part.swapFade,
        }
      : null;
  }

  /**
   * The forearm piece in front of her face and the drawn cup arm crossfading in over the near arm (tests / harness).
   */
  heldProbe(): {
    forearmInFront: boolean;
    crossfading: { file: string; opacity: number; z: number } | null;
  } {
    const ghost = this.cupGhost;
    const arm = this.front.find((p) => p.name === "armNear");
    const next = ghost && ghost.pose && ghost.mesh.visible ? arm?.alts[ghost.pose] : undefined;
    return {
      forearmInFront: this.frontArms.some((front) => front.mesh.visible),
      crossfading: ghost && next ? { file: next.spec.file, opacity: ghost.fade * this.bodyOpacity, z: ghost.z } : null,
    };
  }

  /** Material pair (grade + per-material rim scale) of a part in the current view (tests / harness). */
  partShading(name: string): CharacterMaterials | null {
    const list = this.turn.back ? this.back : this.front;
    return list.find((p) => p.name === name)?.materials ?? null;
  }

  /** Material pairs of the loaded eye-patch overlays (tests / harness). */
  overlayShading(): ReadonlyArray<{ key: RigExpressionKey; materials: CharacterMaterials }> {
    return this.overlays.map((overlay) => ({ key: overlay.key, materials: overlay.materials }));
  }

  /** Current pose readout (tests / harness). */
  probe(): RigPoseProbe {
    return {
      breathPhase: this.breathPhase,
      breath: Math.sin(TAU * this.breathPhase),
      swayAmp: this.swayAmp,
      tailAngle: this.tail.value,
      wingAngle: this.prevWing,
      leanAngle: this.leanSpring.value,
      squash: this.impact.value,
      turnScaleX: this.turn.scaleX,
      facing: this.turn.facing,
      back: this.turn.back,
      dragBlend: this.dragBlend,
      bodyVisible: this.body.visible,
      bodyOpacity: this.bodyOpacity,
      gesture: this.gestures.active,
      emote: this.emotes.active,
      expression: this.expressions.weights,
      expressionTarget: this.expressions.target,
      walkPhase: this.walkPhase,
      walkWeight: this.walkWeight,
      strideScale: this.strideScale,
    };
  }

  /** Approval raise target of the near hand (deg; per-art `openArmNear.raiseDeg` or the default). */
  get raiseNearDeg(): number {
    return this.raiseNear / DEG;
  }

  /** Calibration harness only: idle gestures stop starting on their own; `kind` (if given) plays now. */
  playGestureForCalibration(kind: IdleGestureId | null): void {
    this.gestures.holdForCalibration(kind);
  }

  /** Calibration harness only: jump the gait cycle to `t` (0..1). */
  setWalkPhaseForCalibration(t: number): void {
    if (Number.isFinite(t)) this.walkPhase = frac(t);
  }

  /**
   * Update continuous back-to-front transparent sort keys for every edge & FX child of this rig
   * from its exact floating-point 3D plane depth sum (`baseDepthSum` = tied `root.x + root.z`),
   * matching each part's physical `part.z` offset toward the camera with zero rounding collisions.
   */
  setDepthOrder(baseDepthSum: number): void {
    const zToDepthSum = Math.SQRT2 / this.pxPerUnit;
    for (let i = 0; i < this.front.length; i += 1) {
      const part = this.front[i]!;
      setTransparentSortKey(part.edge, TRANSPARENT_BAND.worldSprites, baseDepthSum + this.liveZ(part) * zToDepthSum, i);
    }
    for (let i = 0; i < this.back.length; i += 1) {
      const part = this.back[i]!;
      setTransparentSortKey(part.edge, TRANSPARENT_BAND.worldSprites, baseDepthSum + part.z * zToDepthSum, i);
    }
    const overlayZ = this.overlayZ();
    for (let i = 0; i < this.overlays.length; i += 1) {
      setTransparentSortKey(this.overlays[i]!.edge, TRANSPARENT_BAND.worldSprites, baseDepthSum + overlayZ * zToDepthSum, this.front.length + i);
    }
    const headZ = this.headZ();
    for (const front of this.frontArms) {
      setTransparentSortKey(front.edge, TRANSPARENT_BAND.worldSprites, baseDepthSum + (headZ + this.zStep * 0.7) * zToDepthSum, this.front.length + this.overlays.length);
      if (front.ghost) setTransparentSortKey(front.ghost.edge, TRANSPARENT_BAND.worldSprites, baseDepthSum + (headZ + this.zStep * 0.72) * zToDepthSum, this.front.length + this.overlays.length);
    }
    if (this.cupGhost) setTransparentSortKey(this.cupGhost.edge, TRANSPARENT_BAND.worldSprites, baseDepthSum + this.cupGhost.z * zToDepthSum, this.front.length + this.overlays.length + 2);
    const fxDepth = baseDepthSum + this.fxZ * zToDepthSum;
    for (const z of this.zzz) setTransparentSortKey(z, TRANSPARENT_BAND.worldSprites, fxDepth, 0);
    for (const sparkle of this.sparkles) setTransparentSortKey(sparkle, TRANSPARENT_BAND.worldSprites, fxDepth, 1);
  }

  update(rawInput: RigFrameInput): void {
    const dt = Number.isFinite(rawInput.dt) && rawInput.dt > 0 ? Math.min(rawInput.dt, 0.25) : 0;
    const screenVx = Number.isFinite(rawInput.screenVx) ? clamp(rawInput.screenVx, -MAX_SCREEN_VELOCITY, MAX_SCREEN_VELOCITY) : 0;
    const screenSpeed = Number.isFinite(rawInput.screenSpeed) ? clamp(rawInput.screenSpeed, 0, MAX_SCREEN_VELOCITY) : 0;
    const input: RigFrameInput =
      dt === rawInput.dt && screenVx === rawInput.screenVx && screenSpeed === rawInput.screenSpeed
        ? rawInput
        : { ...rawInput, dt, screenVx, screenSpeed };
    const { reduceMotion } = input;
    const motion = reduceMotion ? 0.3 : 1;
    const P = this.personality;
    this.idleClock += dt * P.tempo;
    this.workClock += dt;
    this.celebrateT = Math.max(0, this.celebrateT - dt);
    const hopWas = this.hopT;
    this.hopT = Math.max(0, this.hopT - dt);
    this.landT = Math.max(0, this.landT - dt);
    this.sparkleTime += dt;
    if (input.dragging || input.mood === "idle_sleeping") this.emotes.cancel();
    this.emotes.update(dt);

    let weightSum = 0;
    let period = 0;
    let sway = 0;
    for (const key of MOOD_KEYS) {
      const w = expSmooth(this.moodWeights[key], key === input.mood ? 1 : 0, 4, dt);
      this.moodWeights[key] = w;
      weightSum += w;
      period += w * BREATH_PERIOD[key];
      sway += w * SWAY_AMP[key];
    }
    // Continuous breathing phase: the blended period only changes the phase *rate*, so a mood switch
    // never jumps the breath, and sway amplitude follows the same smooth mood weights.
    const blendedPeriod = (period / Math.max(1e-6, weightSum)) * (P.breathScale / P.tempo);
    this.breathPhase = frac(this.breathPhase + dt / Math.max(0.2, blendedPeriod));
    this.swayAmp = sway / Math.max(1e-6, weightSum);
    if (!reduceMotion) {
      this.hairPhase = (this.hairPhase + dt * TAU * 1.35 * P.tempo) % TAU;
      this.tailPhase = (this.tailPhase + dt * TAU * P.tailWaveHz * P.tempo) % TAU;
      this.clothPhase = (this.clothPhase + dt * TAU * 1.9 * P.tempo) % TAU;
    }
    if (hopWas > 0 && this.hopT === 0 && !reduceMotion) this.kickImpact(0.55 * P.bounce);

    // Pick-up / put-down crossfade between the posed rig and the held drag sprite.
    const dragTarget = input.dragging ? 1 : 0;
    if (input.dragging && !this.wasDragging && !reduceMotion) this.dragStretch.reset(0.16);
    this.wasDragging = input.dragging;
    if (reduceMotion) {
      this.dragBlend = dragTarget;
    } else if (this.dragBlend !== dragTarget) {
      const delta = dt / DRAG_FADE_S;
      this.dragBlend =
        dragTarget > this.dragBlend
          ? Math.min(dragTarget, this.dragBlend + delta)
          : Math.max(dragTarget, this.dragBlend - delta);
    }
    if (Math.abs(this.dragBlend - dragTarget) < 1e-4) this.dragBlend = dragTarget;
    const dragVisible = this.dragBlend > 1e-3;
    this.body.visible = this.dragBlend < 0.999;
    this.dragRoot.visible = dragVisible;
    if (dragVisible) this.poseDrag(input);
    else this.pendulum.reset();

    // Approval or a wave: a standing character turns to glance at the camera.
    const wantsCamera = this.moodWeights.awaiting_approval > 0.5 || this.emotes.active === "wave" || this.celebrateT > 0;
    const glanceFront = wantsCamera && this.seatWeight < 0.3 && this.walkWeight < 0.3 && !input.dragging;
    this.turn.request(this.requestedFacing, this.requestedBack && !glanceFront);
    if (this.turn.update(dt, reduceMotion || !this.body.visible)) {
      this.bodyLocalBounds.valid = false;
      this.applyView();
    }

    this.advanceGait(input);
    const visibilityAlpha = clamp(input.visibilityAlpha ?? 1, 0, 1);
    if (this.body.visible) {
      this.layoutBones(input, motion);
      this.setBodyOpacity((1 - smoothstep(0.3, 1, this.dragBlend)) * visibilityAlpha);
    }
    if (input.dragging) this.liftPx = 0;
    this.updateExpressions(input);
    this.drawFx(input);
  }

  /** Inject pendulum swing while dragged (pointer horizontal velocity, px/s). */
  nudgeDrag(pointerVx: number): void {
    if (Number.isFinite(pointerVx)) this.pendulum.impulse(clamp(pointerVx, -MAX_SCREEN_VELOCITY, MAX_SCREEN_VELOCITY));
  }

  destroy(): void {
    for (const part of [...this.front, ...this.back]) part.deformer?.dispose();
    for (const front of this.frontArms) {
      front.geometry.dispose();
      front.rest.dispose();
    }
    disposeObject3D(this.root);
    disposeObject3D(this.floorFx);
  }

  // ── construction ──────────────────────────────────────────────────────────

  private buildView(view: RigView): PartView[] {
    const viewSpec = this.spec[view];
    const variants = this.spec.armVariants;
    const parts = viewSpec.zOrder.flatMap((name, index): PartView[] => {
      const baseSpec = viewSpec.parts[name];
      if (!baseSpec) return [];
      let spec = baseSpec;
      // Back-view arm art (Phase 4) swaps in only when its texture really loaded.
      const backVariant = view === "back" ? (name === "armNear" ? variants.backArmNear : name === "armFar" ? variants.backArmFar : undefined) : undefined;
      if (backVariant && !this.loader.isFallback(backVariant.file)) {
        spec = { ...baseSpec, file: backVariant.file, width: backVariant.width, height: backVariant.height, pivot: backVariant.pivot, scale: backVariant.scale ?? baseSpec.scale, deform: null };
      }
      const texture = this.loader.getTexture(spec.file);
      const leftTexture =
        spec.leftFile && (this.spec.heterochromia.enabled || this.spec.heterochromia.swapHeadKeyWhenFacingLeft)
          ? this.loader.getTexture(spec.leftFile)
          : null;
      // The open palm and the mouth arm are front-view art; each view has its own overhead arms.
      const alts: Partial<Record<ArmPose, ArmAlt>> = {};
      if (name === "armNear" || name === "armFar") {
        const near = name === "armNear";
        const candidates: readonly (readonly [ArmPose, RigArmVariantSpec | undefined])[] = [
          ["open", near && view === "front" ? variants.openArmNear : undefined],
          ["up", view === "front" ? (near ? variants.raisedArmNear : variants.raisedArmFar) : near ? variants.raisedBackArmNear : variants.raisedBackArmFar],
          ["mouth", near && view === "front" ? variants.mouthArm : undefined],
          ["sip", near && view === "front" ? variants.sipArm : undefined],
          ["hold", near && view === "front" ? variants.holdArm : undefined],
        ];
        for (const [pose, art] of candidates) {
          if (!art || this.loader.isFallback(art.file)) continue;
          alts[pose] = {
            spec: { ...baseSpec, file: art.file, width: art.width, height: art.height, pivot: art.pivot, scale: art.scale ?? baseSpec.scale, offset: art.offset ?? baseSpec.offset, deform: null, farTint: pose !== "up" && baseSpec.farTint },
            texture: this.loader.getTexture(art.file),
            raise: (art.raiseDeg ?? (pose === "open" ? RAISE_NEAR_DEG : 0)) * DEG,
            inFront: art.inFront && art.frontFrom === null && view === "front",
          };
        }
      }
      const deformer = spec.deform ? new PartDeformer(spec.deform, spec.width, spec.height) : null;
      const geometry = deformer ? deformer.geometry : this.geometry;
      // Socketed props fade on their own (open-palm hand-off), and so does a near arm that crossfades into its cup
      // drawings, so they own their edge-only switch.
      const ownEdgeOnly = baseSpec.parentPart || (alts.hold && alts.sip) ? { value: 1 } : null;
      const materials = characterMaterials(texture, 0xffffff, this.shade, ownEdgeOnly ?? this.bodyEdgeOnly);
      const mesh = new Mesh(geometry, materials.cutout);
      mesh.matrixAutoUpdate = false;
      mesh.visible = false;
      // Pass 2 rides on the posed part (identity local transform, same quad / deformed mesh).
      const edge = new Mesh(geometry, materials.edge);
      edge.raycast = () => undefined;
      mesh.add(edge);
      this.body.add(mesh);
      return [
        {
          name,
          spec,
          baseSpec: spec,
          mesh,
          edge,
          materials,
          texture,
          leftTexture,
          alts,
          pose: null,
          z: index * this.zStep,
          deformer,
          drive: createDeformDrive(),
          posed: new Affine2D(),
          posedPreScale: new Affine2D(),
          ownRot: 0,
          parent: null,
          propFade: 1,
          ownEdgeOnly,
          swapFade: 1,
        },
      ];
    });
    for (const part of parts) {
      const parentName = part.spec.parentPart;
      part.parent = parentName ? (parts.find((p) => p.name === parentName) ?? null) : null;
    }
    return parts;
  }

  /** Parents before children (the parser already rejected cycles and unknown parents). */
  private evaluationOrder(parts: readonly PartView[]): PartView[] {
    const out: PartView[] = [];
    const placed = new Set<PartView>();
    const visit = (part: PartView): void => {
      if (placed.has(part)) return;
      if (part.parent) visit(part.parent);
      placed.add(part);
      out.push(part);
    };
    for (const part of parts) visit(part);
    return out;
  }

  private buildOverlays(): void {
    const head = this.front.find((p) => p.name === "head");
    if (!head) return;
    const keys: readonly RigExpressionKey[] = ["blink", "sleep", "happy", "alert", "focused"];
    for (const key of keys) {
      const spec = this.spec.expressions[key];
      // Absent or not-yet-generated eye patches are clean no-ops (no fallback textures over the face).
      if (!spec || this.loader.isFallback(spec.src)) continue;
      const texture = this.loader.getTexture(spec.src);
      const leftTexture = spec.leftSrc && !this.loader.isFallback(spec.leftSrc) ? this.loader.getTexture(spec.leftSrc) : null;
      // Same rig-wide grade as the head (shared `shade`), but zero rim: the patch border lies inside the
      // face, so an alpha-edge rim there would trace a glowing rectangle around the eyes.
      const materials = characterMaterials(texture, 0xffffff, this.shade, { value: 1 }, { rimScale: EYE_OVERLAY_RIM_SCALE });
      const mesh = new Mesh(this.geometry, materials.cutout);
      mesh.matrixAutoUpdate = false;
      mesh.visible = false;
      mesh.raycast = () => undefined;
      const edge = new Mesh(this.geometry, materials.edge);
      edge.raycast = () => undefined;
      mesh.add(edge);
      this.body.add(mesh);
      this.overlays.push({ key, spec, mesh, edge, materials, texture, leftTexture, opacity: 0 });
    }
  }

  private buildFrontArms(): void {
    const v = this.spec.armVariants;
    const arm = this.front.find((p) => p.name === "armNear");
    this.armNearGeometry = arm ? arm.mesh.geometry : null;
    this.buildFrontArm("mouth", v.mouthArm?.frontFrom ?? null);
    this.buildFrontArm("up", v.raisedArmNear?.frontFrom ?? null);
    this.buildFrontArm("hold", v.holdArm?.frontFrom ?? null);
    this.buildFrontArm("sip", v.sipArm?.frontFrom ?? null);
  }

  /** Splits one quad at `from`: `front` keeps the part right of it (above it for raised art), else the rest. */
  private splitQuad(pose: ArmPose, from: number, front: boolean): PlaneGeometry {
    // Same texture mapping as the whole arm.
    const geometry = new PlaneGeometry(1, 1);
    const position = geometry.getAttribute("position");
    const uv = geometry.getAttribute("uv");
    for (let i = 0; i < position.count; i += 1) {
      if (pose !== "up" && (position.getX(i) < 0) === front) {
        position.setX(i, from - 0.5);
        uv.setX(i, from);
      } else if (pose === "up" && (position.getY(i) < 0) === front) {
        position.setY(i, 0.5 - from);
        uv.setY(i, 1 - from);
      }
    }
    return geometry;
  }

  private buildFrontArm(pose: ArmPose, from: number | null): void {
    const arm = this.front.find((p) => p.name === "armNear");
    if (!arm || !arm.alts[pose] || from === null || from <= 0 || from >= 1) return;
    const geometry = this.splitQuad(pose, from, true);
    const rest = this.splitQuad(pose, from, false);
    const piece = (materials: CharacterMaterials): { mesh: Mesh<PlaneGeometry, MeshBasicMaterial>; edge: Mesh<PlaneGeometry, MeshBasicMaterial> } => {
      const mesh = new Mesh(geometry, materials.cutout);
      mesh.matrixAutoUpdate = false;
      mesh.visible = false;
      mesh.raycast = () => undefined;
      const edge = new Mesh(geometry, materials.edge);
      edge.raycast = () => undefined;
      mesh.add(edge);
      this.body.add(mesh);
      return { mesh, edge };
    };
    const own = piece(arm.materials);
    const ghost = this.cupGhost && isCupArm(pose) ? piece(this.cupGhost.materials) : null;
    this.frontArms.push({ pose, mesh: own.mesh, edge: own.edge, geometry, rest, ghost });
  }

  /** The cup drawing crossfading in over the near arm (only with both the rest and the lips drawings). */
  private buildCupGhost(): void {
    const arm = this.front.find((p) => p.name === "armNear");
    const first = arm?.alts.hold;
    if (!arm || !first || !arm.alts.sip) return;
    const edgeOnly = { value: 1 };
    const materials = characterMaterials(first.texture, 0xffffff, this.shade, edgeOnly);
    const mesh = new Mesh(this.geometry, materials.cutout);
    mesh.matrixAutoUpdate = false;
    mesh.visible = false;
    mesh.raycast = () => undefined;
    const edge = new Mesh(this.geometry, materials.edge);
    edge.raycast = () => undefined;
    mesh.add(edge);
    this.body.add(mesh);
    this.cupGhost = { mesh, edge, materials, edgeOnly, pose: null, fade: 0, posed: new Affine2D(), z: 0 };
  }

  /** Layer depth of a part now: lifted art marked `inFront` passes over the head and its eye patches. */
  private liveZ(part: PartView): number {
    const alt = part.pose ? part.alts[part.pose] : undefined;
    return alt?.inFront ? this.headZ() + this.zStep * (part.name === "armNear" ? 0.65 : 0.6) : part.z;
  }

  private headZ(): number {
    return this.front.find((p) => p.name === "head")?.z ?? 0;
  }

  private overlayZ(): number {
    const head = this.front.find((p) => p.name === "head");
    return (head?.z ?? 0) + this.zStep * 0.5;
  }

  private tintPart(part: PartView): void {
    const color = part.spec.farTint ? this.scratchColor : null;
    if (color) {
      part.materials.cutout.color.copy(color);
      part.materials.edge.color.copy(color);
    }
  }

  private partFile(part: PartView): string {
    const alt = part.pose ? part.alts[part.pose] : undefined;
    if (alt) return alt.spec.file;
    const wantLeft = !this.turn.back && this.turn.facing < 0 && part.leftTexture !== null && part.spec.leftFile !== null;
    return wantLeft && part.spec.leftFile ? part.spec.leftFile : part.spec.file;
  }

  private setPartTexture(part: PartView, texture: Texture): void {
    if (part.materials.cutout.map === texture) return;
    part.materials.cutout.map = texture;
    part.materials.cutout.needsUpdate = true;
    part.materials.edge.map = texture;
    part.materials.edge.needsUpdate = true;
  }

  private applyView(): void {
    const isBack = this.turn.back;
    for (const part of this.front) {
      part.mesh.visible = !isBack;
      // Gemini heterochromia: the left-facing head art keeps rose-pink/golden irises anatomically
      // correct after the horizontal mirror.
      const wantLeft = this.turn.facing < 0 && part.leftTexture !== null;
      if (!part.pose) this.setPartTexture(part, wantLeft && part.leftTexture ? part.leftTexture : part.texture);
    }
    for (const part of this.back) part.mesh.visible = isBack;
  }

  /** Whole-rig opacity for the drag crossfade: below 1 the rig drops its depth cutout (translucent). */
  private setBodyOpacity(opacity: number): void {
    if (Math.abs(opacity - this.bodyOpacity) < 1e-4) return;
    this.bodyOpacity = opacity;
    this.bodyEdgeOnly.value = opacity < 0.999 ? 0 : 1;
    for (const part of this.front) this.syncPartOpacity(part);
    for (const part of this.back) this.syncPartOpacity(part);
  }

  /** Push rig opacity x prop fade x drawing swap into one part's 2-pass pair (translucent below 1: no depth cutout). */
  private syncPartOpacity(part: PartView): void {
    const opacity = this.bodyOpacity * part.propFade * part.swapFade;
    const translucent = opacity < 0.999;
    part.materials.cutout.visible = !translucent;
    part.materials.edge.opacity = opacity;
    if (part.ownEdgeOnly) part.ownEdgeOnly.value = translucent ? 0 : 1;
  }

  // ── gait ──────────────────────────────────────────────────────────────────

  private advanceGait(input: RigFrameInput): void {
    const { dt } = input;
    const moving = input.moving && !input.dragging && input.screenSpeed > 1e-3;
    if (input.dragging) {
      this.isWalking = false;
      this.finishingStep = false;
    } else if (moving) {
      if (!this.isWalking) {
        this.isWalking = true;
        if (this.walkWeight < 0.15) this.walkPhase = 0.8;
      }
      this.finishingStep = false;
    } else if (this.isWalking) {
      this.finishingStep = true;
    }

    const baseStride = this.baseStridePx;
    if (moving) {
      this.lastWalkSpeed = input.screenSpeed;
      const rawHz = input.screenSpeed / baseStride;
      const targetStrideScale = clamp(rawHz / GAIT_STRIDE_WIDEN_HZ, 1, GAIT_MAX_STRIDE_SCALE);
      this.strideScale = input.reduceMotion ? targetStrideScale : expSmooth(this.strideScale, targetStrideScale, 14, dt);
      const effStride = baseStride * this.strideScale;
      const cadenceHz = clamp(input.screenSpeed / effStride, 0, GAIT_MAX_CADENCE_HZ);
      this.walkPhase = frac(this.walkPhase + dt * cadenceHz);
    } else if (this.finishingStep && this.isWalking) {
      const prevS = frac(2 * this.walkPhase);
      if (prevS >= 0.5 || input.reduceMotion) {
        this.isWalking = false;
        this.finishingStep = false;
      } else {
        const effStride = baseStride * this.strideScale;
        const settleHz = clamp(this.lastWalkSpeed / effStride, GAIT_SETTLE_MIN_HZ, GAIT_SETTLE_MAX_HZ);
        const dPhase = dt * settleHz;
        const remainPhase = (0.5 - prevS) * 0.5;
        if (dPhase >= remainPhase) {
          this.walkPhase = frac(this.walkPhase + remainPhase);
          this.isWalking = false;
          this.finishingStep = false;
        } else {
          this.walkPhase = frac(this.walkPhase + dPhase);
        }
      }
    } else if (!this.isWalking) {
      this.strideScale = input.reduceMotion ? 1 : expSmooth(this.strideScale, 1, 10, dt);
    }

    const blend = 1 - Math.exp(-dt / 0.07);
    const atStation = !this.isWalking && input.station !== null;
    if (input.station) {
      this.workStyle = input.station.workStyle;
      this.seatedPose = input.station.seatedPose;
    }
    this.prevWalkWeight = this.walkWeight;
    this.walkWeight += ((this.isWalking ? 1 : 0) - this.walkWeight) * blend;
    this.seatWeight += ((atStation && this.seatedPose ? 1 : 0) - this.seatWeight) * blend;
    // Subagents have no desk of their own: they tap away on the spot while they run.
    const miniWorking = this.compactArms && !this.isWalking && !input.dragging && input.mood === "running_turn";
    if (miniWorking && !input.station) this.workStyle = "typing";
    const working = (atStation && input.mood === "running_turn") || miniWorking;
    this.workWeight += ((working ? 1 : 0) - this.workWeight) * blend;
    const visiting = !this.isWalking && !input.dragging && input.station === null && (input.visit ?? null) !== null;
    if (visiting && input.visit) this.visitKind = input.visit;
    this.visitWeight = expSmooth(this.visitWeight, visiting ? 1 : 0, 3.5, dt);
    if (this.visitWeight < 0.005 && !visiting) this.visitKind = null;

    // 120 Hz secondary springs (hair / tail / wing), PoC targets.
    const ax = clamp((input.screenVx - this.prevScreenVx) / Math.max(1e-3, dt), -MAX_SCREEN_ACCEL, MAX_SCREEN_ACCEL);
    this.prevScreenVx = input.screenVx;
    const facing = this.turn.facing;
    const localVx = (input.screenVx * facing) / this.spec.headH;
    const localAx = (ax * facing) / this.spec.headH;
    const { pyCurve } = this.kin.walkCurves;
    const sNow = frac(2 * this.walkPhase);
    const pyAcc = (evalCurve(sNow, pyCurve) - evalCurve(sNow - 0.04, pyCurve)) * 16 * this.walkWeight;
    const frozen = input.freezeSprings;
    this.hair.step(dt, 0.06 * localVx + 0.004 * localAx + 0.035 * pyAcc, frozen);
    this.tail.step(dt, 0.05 * localVx + 0.004 * localAx + 0.03 * pyAcc, frozen);
    this.wing.step(dt, 0.035 * localVx + 0.003 * localAx + 0.045 * pyAcc, frozen);
    // Lean into a starting walk, pitch forward and settle (spring overshoot) when stopping.
    const dWalk = Math.abs(this.walkWeight - this.prevWalkWeight) / Math.max(1e-3, dt);
    this.leanSpring.step(dt, 7 * DEG * clamp(dWalk * 0.2, 0, 1), frozen);
    this.impact.step(dt, 0, frozen);
    this.dragStretch.step(dt, 0, frozen);

    const idle =
      this.walkWeight < 0.05 &&
      this.workWeight < 0.05 &&
      !input.dragging &&
      this.celebrateT === 0 &&
      this.moodWeights.awaiting_approval < 0.3 &&
      this.visitWeight < 0.3 &&
      this.hopT === 0 &&
      this.landT === 0 &&
      this.emotes.active === null;
    const sleeping = this.moodWeights.idle_sleeping > 0.6 && this.walkWeight < 0.1 && !input.dragging;
    if (this.gesturesEnabled) {
      const before = this.gestures.active;
      this.gestures.update(dt, { idle, sleeping, hasTail: this.hasTail, hasWings: this.hasWings, reduceMotion: input.reduceMotion });
      // A tail flick starts with a real kick through the tail spring.
      if (this.gestures.active === "tailFlick" && before !== "tailFlick" && !frozen) this.tail.velocity += 3.2 * this.gestures.side;
    }
  }

  private kickImpact(amount: number): void {
    this.impact.velocity += 2.4 * amount;
  }

  // ── pose ──────────────────────────────────────────────────────────────────

  private layoutBones(input: RigFrameInput, motion: number): void {
    const spec = this.spec;
    const P = this.personality;
    const { pyCurve, squashCurve, legCurveDeg } = this.kin.walkCurves;
    const mw = this.moodWeights;
    const walkW = this.walkWeight;
    const workW = this.workWeight;
    const seatW = this.seatWeight;
    const sleepW = mw.idle_sleeping;
    const readyW = mw.ready_hot;
    const alertW = mw.awaiting_approval;
    const t = this.walkPhase;
    const s = frac(2 * t);
    const ic = this.idleClock;
    const wc = this.workClock;
    const Hpx = spec.headH;
    const still = 1 - walkW;
    const g = this.gestures;
    const glanceE = g.weight("glance");
    const stretchE = g.weight("stretch") * (1 - seatW);
    const shiftE = g.weight("weightShift") * (1 - seatW);
    const flickE = g.weight("tailFlick");
    const yawnE = g.weight("yawn") * (1 - seatW);
    const wingStretchE = g.weight("wingStretch");
    const nodP = g.active === "nod" ? g.progress : -1;
    const side = g.side;
    const visitW = this.visitWeight;
    const visit = this.visitKind;
    const sipW = visit === "sip" ? visitW : 0;
    const loungeW = visit === "lounge" ? visitW : 0;
    const playW = visit === "play" ? visitW : 0;
    const admireW = visit === "admire" ? visitW : 0;
    // Requested emotes, held back while walking.
    const em = this.emotes;
    const emoteStill = clamp(1 - walkW * 1.4, 0, 1);
    const waveE = em.weight("wave") * emoteStill;
    const nodE = em.weight("nod");
    const thinkE = em.weight("think");
    const coffeeE = em.weight("coffee") * emoteStill;
    // A cup in the near hand (coffee bar or coffee emote): `cupLift` 0 at the chest, 1 at the lips.
    const visitSip = sipMotion(frac(ic / SIP_CYCLE_S), SIP_VISIT_TIMING.raise, SIP_VISIT_TIMING.tip, SIP_VISIT_TIMING.lower);
    const emoteSip = sipMotion(em.progress, SIP_EMOTE_TIMING.raise, SIP_EMOTE_TIMING.tip, SIP_EMOTE_TIMING.lower);
    const cupHold = Math.max(sipW, coffeeE);
    const cupLift = sipW >= coffeeE ? visitSip.lift : emoteSip.lift;
    const cupTip = (sipW >= coffeeE ? visitSip.tip : emoteSip.tip) * smoothstep(OPEN_PALM_SWAP, 1, cupHold) * motion;
    this.sipTip = cupTip;
    const talkE = em.talkWeight * (1 - sleepW) * motion;

    // Celebration: anticipation crouch, then hops with squash + rebound on every touchdown.
    const cheerTotal = CELEBRATION_DURATION_S + CHEER_ANTICIPATION_S;
    const cheerElapsed = this.celebrateT > 0 ? cheerTotal - this.celebrateT : -1;
    const crouchW =
      cheerElapsed < 0
        ? 0
        : cheerElapsed < CHEER_ANTICIPATION_S
          ? Math.sin((Math.PI / 2) * (cheerElapsed / CHEER_ANTICIPATION_S))
          : Math.max(0, 1 - (cheerElapsed - CHEER_ANTICIPATION_S) / 0.07);
    const cheerRemain = cheerElapsed < CHEER_ANTICIPATION_S ? 0 : this.celebrateT;
    const celebrateW = cheerRemain > 0 ? clamp(cheerRemain / 0.25, 0, 1) * clamp((CELEBRATION_DURATION_S - cheerRemain) / 0.2, 0, 1) : 0;
    const cheerP = cheerRemain > 0 ? 1 - cheerRemain / CELEBRATION_DURATION_S : 0;

    // Breathing on the continuous phase (no pop across mood switches).
    const breathAmp = (1 + 0.2 * readyW + 0.25 * sleepW + 0.15 * loungeW) * motion;
    const idleBreath = Math.sin(TAU * this.breathPhase);
    const pyWalk = evalCurve(s, pyCurve) * Hpx * walkW;
    // Arcade play: lean with the stick, flinch back on a lost heart, slump after a loss.
    const cue = this.playCue;
    const cueLean = cue.lean * playW * motion;
    const cueFlinch = cue.flinch * playW * motion;
    const cueSlump = cue.slump * playW;
    const pelvisY = pyWalk + idleBreath * 1.3 * breathAmp * still + 2.5 * sleepW - 1.5 * stretchE + 3 * crouchW + 2 * cueSlump + 1.5 * cueFlinch;
    const pelvisX = 2.8 * side * shiftE + 2.5 * cueLean;
    const bodySy =
      1 + (evalCurve(s, squashCurve) - 1) * walkW + 0.011 * breathAmp * idleBreath * still + 0.026 * stretchE + 0.014 * yawnE - 0.03 * crouchW;
    const bodySx = 1 / Math.sqrt(bodySy);
    const pelvisRot = 2 * DEG * Math.sin(TAU * t) * walkW + 2.4 * DEG * side * shiftE;
    const posture = P.postureDeg * DEG * still * (1 - sleepW) * (1 - seatW * 0.5);
    const torsoRot =
      (5.5 + 1.4 * Math.sin(TAU * (s - 0.1))) * DEG * walkW +
      2 * DEG * Math.sin(wc * 4) * workW * motion +
      6 * DEG * sleepW * still -
      3 * DEG * celebrateW +
      posture +
      this.leanSpring.value -
      4 * DEG * stretchE -
      2 * DEG * side * shiftE -
      3 * DEG * yawnE -
      1.2 * DEG * side * glanceE -
      2 * DEG * alertW * still -
      5 * DEG * loungeW +
      2 * DEG * admireW +
      5 * DEG * crouchW +
      4 * DEG * cueLean -
      7 * DEG * cueFlinch +
      9 * DEG * cueSlump;

    const nearLeg = evalLeg(t, spec.legLen, pyWalk, walkW, legCurveDeg);
    const farLeg = evalLeg(t + 0.5, spec.legLen, pyWalk, walkW, legCurveDeg);
    const swingNear = frac(t) > 0.6 ? Math.sin((Math.PI * (frac(t) - 0.6)) / 0.4) : 0;
    const swingFar = frac(t + 0.5) > 0.6 ? Math.sin((Math.PI * (frac(t + 0.5) - 0.6)) / 0.4) : 0;
    const seated = this.turn.back ? this.kin.seatedAdjustments.back : this.kin.seatedAdjustments.front;
    const sitRot = seated.legRotDeg * DEG * seatW;
    const sitSy = 1 - (1 - seated.legScaleY) * seatW;
    const sitShift = seated.legShiftX * seatW;
    const kneeSeat = seated.kneeFoldDeg * DEG * seatW;
    const kneeCrouch = (14 * crouchW + 10 * clamp(this.impact.value * 4, 0, 1)) * DEG;

    // Arms + elbows.
    const idleArm = 1.6 * DEG * Math.sin(TAU * (ic / 2.6 - 0.1)) * clamp(1 - walkW - workW * 0.8, 0, 1) * motion;
    let nearArmRot = evalArm(t, 1, walkW).rot + idleArm;
    let farArmRot = evalArm(t + 0.5, 0.82, walkW).rot - idleArm;
    let nearElbow = 0;
    let farElbow = 0;
    const lift = this.liftScale;
    if (workW > 0.01) {
      const osc = motion;
      const rate = P.typingRate;
      switch (this.workStyle) {
        case "sketching":
          nearArmRot += (-38 * DEG * lift + Math.sin(wc * 6.5 * rate) * 14 * DEG * osc) * workW;
          farArmRot += (-16 * DEG * lift + Math.sin(wc * 1.3) * 2 * DEG * osc) * workW;
          nearElbow += (-12 * DEG + Math.sin(wc * 6.5 * rate + 0.8) * 6 * DEG * osc) * workW;
          break;
        case "reading": {
          const flipPhase = frac(wc / P.pageTurnS);
          const flip = flipPhase > 0.85 ? Math.sin(((flipPhase - 0.85) / 0.15) * Math.PI) * 14 * DEG * osc : 0;
          nearArmRot += (-32 * DEG * lift + Math.sin(wc * 0.8) * 4 * DEG * osc + flip) * workW;
          farArmRot += (-32 * DEG * lift - Math.sin(wc * 0.8) * 2.5 * DEG * osc - flip * 0.6) * workW;
          nearElbow += (-18 * DEG + flip * 0.4) * workW;
          farElbow += -14 * DEG * workW;
          break;
        }
        case "writing":
          nearArmRot += (-42 * DEG * lift + Math.sin(wc * 3 * rate) * 12 * DEG * osc) * workW;
          farArmRot += -10 * DEG * lift * workW;
          nearElbow += (-14 * DEG + Math.sin(wc * 3 * rate + 1.2) * 6 * DEG * osc) * workW;
          break;
        case "typing":
          nearArmRot += (-34 * DEG * lift + Math.sin(wc * 16 * rate) * 11 * DEG * osc) * workW;
          farArmRot += (-34 * DEG * lift - Math.sin(wc * 16 * rate) * 11 * DEG * osc) * workW;
          nearElbow += (-10 * DEG + Math.sin(wc * 16 * rate + 0.9) * 8 * DEG * osc) * workW;
          farElbow += (-10 * DEG - Math.sin(wc * 16 * rate + 0.9) * 8 * DEG * osc) * workW;
          break;
        case "none":
          break;
      }
    }
    // Lounge / decor visits.
    if (visitW > 0.001) {
      // Until the bent cup arm swaps in, the hand comes forward to take the cup.
      nearArmRot = mix(nearArmRot, -14 * DEG * lift, sipW);
      farArmRot = mix(farArmRot, this.farArmHangs ? 0 : -22 * DEG, sipW);
      nearElbow += -14 * DEG * sipW;
      nearArmRot = mix(nearArmRot, 5 * DEG + Math.sin(ic * 0.7) * 2 * DEG * motion, admireW);
      farArmRot = mix(farArmRot, 4 * DEG, admireW);
      nearArmRot = mix(nearArmRot, -38 * DEG * lift + Math.sin(wc * 14 * P.typingRate) * 10 * DEG * motion, playW);
      farArmRot = mix(farArmRot, -36 * DEG * lift - Math.sin(wc * 14 * P.typingRate + 1) * 10 * DEG * motion, playW);
      nearElbow += -12 * DEG * playW;
      farElbow += -12 * DEG * playW;
      nearArmRot = mix(nearArmRot, 6 * DEG, loungeW);
      farArmRot = mix(farArmRot, 4 * DEG, loungeW);
    }
    // Idle gestures (the stretching near hand opens and reaches forward, see `RAISE_NEAR_DEG`).
    nearArmRot = mix(nearArmRot, this.raiseNear + STRETCH_RAISE_OFFSET_DEG * DEG, stretchE);
    farArmRot = mix(farArmRot, -56 * DEG * lift, stretchE);
    nearArmRot = mix(nearArmRot, this.reachNear, yawnE);
    farArmRot += YAWN_FAR_DEG * DEG * yawnE;
    nearElbow += -20 * DEG * yawnE;
    // Approval: raised attention hand with a small wave (standing or seated).
    const raiseW = alertW * (1 - workW) * clamp(1 - walkW * 0.8, 0, 1) * (1 - celebrateW) * (1 - stretchE);
    if (raiseW > 0.001) {
      nearArmRot = mix(nearArmRot, this.raiseNear + Math.sin(ic * 5.5) * 7 * DEG * motion, raiseW);
      nearElbow += (-14 * DEG + Math.sin(ic * 5.5 + 0.6) * 5 * DEG * motion) * raiseW;
    }
    if (coffeeE > 0.001) {
      nearArmRot = mix(nearArmRot, -14 * DEG * lift, coffeeE);
      farArmRot = mix(farArmRot, this.farArmHangs ? 0 : -22 * DEG, coffeeE);
      nearElbow = mix(nearElbow, -14 * DEG, coffeeE);
    }
    const waveW = waveE * (1 - celebrateW) * (1 - raiseW);
    if (waveW > 0.001) {
      nearArmRot = mix(nearArmRot, this.raiseNear + Math.sin(em.progress * TAU * 5) * 9 * DEG * motion, waveW);
      nearElbow = mix(nearElbow, (-14 + Math.sin(em.progress * TAU * 5 + 0.6) * 7 * motion) * DEG, waveW);
    }
    if (crouchW > 0) {
      nearArmRot = mix(nearArmRot, 3 * DEG, crouchW * 0.7);
      farArmRot = mix(farArmRot, 2 * DEG, crouchW * 0.7);
    }
    if (celebrateW > 0) {
      const wave = Math.sin(this.sparkleTime * 9) * 12 * DEG * motion;
      nearArmRot = nearArmRot * (1 - celebrateW) + (this.raiseNear + CHEER_RAISE_OFFSET_DEG * DEG + wave * CHEER_NEAR_SWAY) * celebrateW;
      farArmRot = farArmRot * (1 - celebrateW) + (-43 * DEG * lift - wave * CHEER_NEAR_SWAY) * celebrateW;
      nearElbow = mix(nearElbow, -16 * DEG + wave * 0.5, celebrateW);
      farElbow = mix(farElbow, -16 * DEG - wave * 0.5, celebrateW);
    }
    nearElbow = clamp(nearElbow, -ELBOW_LIMIT, ELBOW_LIMIT);
    farElbow = clamp(farElbow, -ELBOW_LIMIT, ELBOW_LIMIT);

    // Head.
    const nodCurve = nodP < 0 ? 0 : nodP < 0.78 ? smoothstep(0, 0.78, nodP) : 1 - smoothstep(0.78, 0.9, nodP);
    const headRot =
      (-3.5 - 0.8 * Math.sin(TAU * (s - 0.15)) - 0.9 * Math.sin(TAU * (t - 0.05))) * DEG * walkW +
      1.4 * DEG * Math.sin((TAU * ic) / 3.4) * still * motion +
      P.headTiltDeg * DEG * Math.sin(ic * 0.45 + 0.7) * still * (1 - sleepW) * motion +
      3 * DEG * Math.sin(wc * 2.5) * workW * motion +
      (8 + 3 * Math.sin(ic * 1.1) * motion) * DEG * sleepW +
      11 * DEG * nodCurve +
      (-2.5 + 2 * Math.sin(ic * 0.9) * motion) * DEG * readyW * still +
      (this.workStyle === "reading" ? 5 * DEG * workW : 0) -
      4 * DEG * alertW -
      2.5 * DEG * Math.sin(ic * 2.2) * alertW * motion -
      6 * DEG * side * glanceE -
      6 * DEG * stretchE -
      9 * DEG * yawnE +
      (-6 + 3 * Math.sin(ic * 0.6) * motion) * DEG * admireW +
      // The head dips to meet the rising cup, then tips back with it.
      (2.5 * cupLift - 7 * cupTip) * DEG * cupHold +
      4 * DEG * loungeW +
      11 * DEG * nodE * Math.max(0, Math.sin(em.progress * TAU * 2)) -
      (5 + 2 * Math.sin(ic * 1.3) * motion) * DEG * thinkE -
      4 * DEG * waveE +
      2.2 * DEG * Math.sin(wc * 10.5) * talkE;
    const headMicroBob = clamp(0.35 * (evalCurve(s - 0.06, pyCurve) - evalCurve(s, pyCurve)) * Hpx * walkW, -2.5, 2.5);

    // Secondary motion: rigid share + deformer drives.
    const sway = this.swayAmp * motion;
    const hairSway = this.hair.value;
    const tailWave = P.tailWaveDeg * DEG * (0.45 + 0.55 * sway / 1.6) * (1 + 0.6 * walkW) * motion;
    const tailWag =
      this.tail.value * 0.65 +
      5 * DEG * Math.sin(TAU * (t + 0.3)) * walkW +
      3 * DEG * sway * Math.sin(ic * 2.2) * still +
      12 * DEG * Math.sin(TAU * g.progress * 2) * flickE * side;
    const wingFlap =
      this.wing.value +
      9 * DEG * Math.sin(TAU * (s - 0.2)) * walkW +
      4 * DEG * sway * Math.sin(ic * 2.5) * still +
      14 * DEG * celebrateW * Math.sin(this.sparkleTime * 12) +
      24 * DEG * wingStretchE;
    this.wingVel = (wingFlap - this.prevWing) / Math.max(1e-3, input.dt);
    this.prevWing = wingFlap;
    const hemSway = clamp(-hairSway * 16, -10, 10) + 1.6 * Math.sin(TAU * t) * walkW;
    const hemFlutter = (0.9 * sway * still + 2.4 * walkW + 1.6 * celebrateW + 1.2 * crouchW) * motion;

    // Jumps / hops lift the whole body (world px).
    let hopPx = 0;
    if (!input.reduceMotion) {
      if (cheerRemain > 0) {
        hopPx += Math.abs(Math.sin(TAU * cheerP)) * 26 * (1 - 0.35 * cheerP) * P.bounce;
        // Squash + rebound on each touchdown (mid-cycle and the final landing).
        if ((this.prevCheerP < 0.5 && cheerP >= 0.5) || (this.prevCheerP < 0.995 && cheerP >= 0.995)) this.kickImpact(0.8 * P.bounce);
      }
      if (this.hopT > 0) hopPx += Math.sin(Math.PI * (1 - this.hopT / MENTION_HOP_DURATION_S)) * 14 * P.bounce;
      if (alertW > 0.05 && walkW < 0.5) {
        const phase = frac(ic / 1.4);
        hopPx += (phase < 0.3 ? Math.sin((phase / 0.3) * Math.PI) * 6 : 0) * alertW * P.bounce;
        if (this.prevAlertPhase < 0.3 && phase >= 0.3) this.kickImpact(0.25 * alertW * P.bounce);
        this.prevAlertPhase = phase;
      }
      hopPx += this.turn.hop * 3 * P.bounce;
      // Bounce on a streak at the arcade.
      if (cue.bounce > 0 && playW > 0.05) hopPx += Math.abs(Math.sin(ic * 7.5)) * 5 * cue.bounce * playW * P.bounce;
    }
    this.prevCheerP = cheerRemain > 0 ? cheerP : 0;
    this.liftPx = hopPx;
    // Landing squash (damped wobble), impact spring rebound, crouch and mid-air fall stretch, at the feet.
    let squash = this.impact.value + 0.06 * crouchW;
    if (this.landT > 0 && !input.reduceMotion) {
      const p = LAND_DURATION_S - this.landT;
      squash += (0.1 + 0.16 * this.landImpact) * Math.exp(-7.5 * p) * Math.cos(17 * p);
    }
    // Pick-up stretch while the rig crossfades into the drag sprite.
    const dragE = Math.sin((Math.PI / 2) * clamp(this.dragBlend * 1.4, 0, 1));
    const stretch = 0.08 * this.fallStretch + 0.14 * dragE;
    const sy = (1 - squash + stretch) * this.scale;
    const sx = (1 + squash * 0.6 - stretch * 0.5) * this.scale * this.turn.scaleX;
    this.body.scale.set(this.turn.facing * sx, sy, 1);
    this.body.position.y = hopPx + 6 * dragE;

    // Bones.
    const pelvis = this.mPelvis.identity().translate(pelvisX, spec.hipY + pelvisY).rotate(pelvisRot);
    const torso = this.mTorso.copyFrom(pelvis).translate(0, spec.torsoPivotY).rotate(torsoRot).scale(bodySx, bodySy);
    const neck = this.mNeck
      .copyFrom(torso)
      .translate(spec.neckOffset.x, spec.neckOffset.y)
      .scale(1 / bodySx, 1 / bodySy)
      .translate(0, headMicroBob);

    const isBack = this.turn.back;
    const parts = isBack ? this.backOrder : this.frontOrder;
    let minX = Infinity;
    let minY = Infinity;
    let maxX = -Infinity;
    let maxY = -Infinity;
    // Raised-hand drive: the near hand opens past `OPEN_PALM_SWAP`; a prop it holds fades out just before.
    const gestureArmWeight = Math.max(raiseW, celebrateW, stretchE, yawnE, waveW, coffeeE);
    // The far arm only takes part in two-handed gestures: for the others it goes on hanging.
    const farGestureWeight = Math.max(celebrateW, stretchE, this.farArmHangs ? 0 : coffeeE);
    const farVisitW = this.farArmHangs ? Math.max(0, visitW - sipW) : visitW;
    const openDrive = Math.max(raiseW, celebrateW, stretchE, waveW);
    const overheadNear = Math.max(celebrateW, stretchE, waveW, raiseW);
    const overheadFar = Math.max(celebrateW, stretchE);
    // A held cup keeps the bent mouth arm on from the swap, lowered to the chest between sips.
    const mouthDrive = Math.max(yawnE, cupHold);
    const holdsCup = cupHold > OPEN_PALM_SWAP && cupHold >= yawnE;
    // Taking the cup up (and putting it down): the drawn rest arm crossfades in over the plain arm.
    const takeCup = cupHold >= yawnE ? smoothstep(OPEN_PALM_PROP_FADE_START, OPEN_PALM_SWAP, cupHold) : 0;
    const cheerWave = Math.sin(this.sparkleTime * 9) * celebrateW;
    const overheadSwing = (9 * cheerWave + 13 * Math.sin(em.progress * TAU * 5) * waveW * (1 - celebrateW) + 8 * Math.sin(ic * 5.5) * raiseW * (1 - celebrateW)) * DEG * motion;
    // Hands that type, draw, write, play or sip put their book away first; reading keeps it.
    const stowW = Math.max(this.workStyle === "reading" || this.workStyle === "none" ? 0 : workW, sipW, playW, coffeeE);
    const stowFade = 1 - smoothstep(OPEN_PALM_PROP_FADE_START, OPEN_PALM_SWAP, stowW);
    const heldPropFade = Math.min(stowFade, 1 - smoothstep(OPEN_PALM_PROP_FADE_START, OPEN_PALM_SWAP, Math.max(openDrive, mouthDrive)));
    const ghost = this.cupGhost;
    let ghostAlt: ArmAlt | null = null;
    for (const part of parts) {
      const { name } = part;
      // Lifted hands swap to the art drawn for that pose: overhead, at the mouth, or the low open palm.
      const overhead = name === "armNear" ? overheadNear : name === "armFar" ? overheadFar : 0;
      let cupPick: CupPick | null = null;
      if (name === "armNear" || name === "armFar") {
        const { alts } = part;
        cupPick = name === "armNear" && holdsCup && overhead < 0.2 ? this.pickCupArm(alts, cupLift) : null;
        const cupArm = cupPick?.pose ?? null;
        const pose: ArmPose | null =
          alts.up && overhead > OPEN_PALM_SWAP
            ? "up"
            : cupArm
              ? cupArm
              : alts.mouth && yawnE > OPEN_PALM_SWAP && overhead < 0.2
                ? "mouth"
                : alts.open && openDrive > OPEN_PALM_SWAP
                  ? "open"
                  : null;
        if (pose !== part.pose) {
          part.pose = pose;
          const alt = pose ? alts[pose] : undefined;
          part.spec = alt ? alt.spec : part.baseSpec;
          this.setPartTexture(part, alt ? alt.texture : part.texture);
          if (alt && part.deformer) part.deformer.reset();
          // Overhead far arms are lit like the head they rise beside, not like a shaded far limb.
          if (part.baseSpec.farTint) {
            const tint = part.spec.farTint ? this.scratchColor : this.untinted;
            part.materials.cutout.color.copy(tint);
            part.materials.edge.color.copy(tint);
          }
        }
      }
      const armAlt = part.pose ? part.alts[part.pose] : undefined;
      const p = part.spec;
      const m = part.posed;
      let own = 0;
      if (part.parent) {
        this.attachToSocket(part, part.parent, m);
      } else {
        switch (p.parent) {
          case "pelvis":
            m.copyFrom(pelvis);
            break;
          case "torso":
            m.copyFrom(torso);
            break;
          case "neck":
            m.copyFrom(neck).rotate(headRot + (name === "backHair" ? hairSway * 0.4 : name === "head" && isBack ? hairSway * 0.3 : 0));
            break;
        }
      }
      const drive = resetDeformDrive(part.drive);
      if (name === "legFar" || name === "legNear") {
        const leg = name === "legFar" ? farLeg : nearLeg;
        const stance = frac(name === "legFar" ? t + 0.5 : t) <= 0.6;
        const walkRot = leg.rot * this.strideScale;
        const walkSy =
          stance && this.strideScale > 1.001
            ? clamp(leg.sy * (Math.cos(leg.rot) / Math.max(0.5, Math.cos(walkRot))), 0.89, 1.16)
            : leg.sy;
        own = walkRot + sitRot;
        m.translate(p.offset.x + sitShift, p.offset.y + leg.liftY).rotate(own).scale(1, walkSy * sitSy);
        drive.bend = kneeSeat + kneeCrouch + 16 * DEG * (name === "legFar" ? swingFar : swingNear) * walkW;
      } else if (name === "armFar" || name === "armNear") {
        const far = name === "armFar";
        const swing = far ? farArmRot : nearArmRot;
        const elbow = far ? farElbow : nearElbow;
        // The cutout's hand already points forward. Hang it down when idle, and cap every forward lift
        // so the hand stays in front of the head. Back views swing around their own forward rest.
        const gesture = far ? farGestureWeight : gestureArmWeight;
        const relax = still * (1 - workW) * (1 - (far ? farVisitW : visitW)) * (1 - gesture);
        if (isBack) {
          own = (part.baseSpec.restDeg ?? (far ? BACK_REST_FAR_DEG : BACK_REST_NEAR_DEG)) * DEG * (1 - gesture) + clamp(swing * (far ? 0.6 : 0.85), this.reachNear, 8 * DEG);
        } else if (this.compactArms) {
          const active = Math.max(gesture, workW);
          own = mix(24, 10, walkW) * DEG * (1 - active) + clamp(swing * mix(0.5, 0.8, active), this.reachNear, 8 * DEG);
        } else {
          // The near hand hangs. The far hand rests a little forward, or it would hide behind the skirt.
          const busy = Math.max(workW, playW) * (1 - gesture);
          const hang = swing + ((part.baseSpec.restDeg ?? (far ? FAR_REST_DEG : NEAR_REST_DEG)) * relax + (part.baseSpec.workDeg ?? 0) * busy) * DEG;
          own = Math.max(this.reachNear, mix(hang, Math.min(hang, 26 * DEG), seatW));
        }
        drive.bend = mix(clamp(elbow, -14 * DEG, 14 * DEG), elbow, gesture) + (part.baseSpec.restBendDeg ?? 0) * DEG * relax;
        // Only the hand of a split arm passes over the head, so it may not cross the face on its way up.
        const outward = !far && !isBack && overhead > 0 && this.frontArms.some((front) => front.pose === "up");
        if (outward) {
          const k = smoothstep(0, OPEN_PALM_SWAP, overhead);
          own = mix(own, (part.baseSpec.restDeg ?? NEAR_REST_DEG) * DEG + OUTWARD_SWING_DEG * DEG, k);
          drive.bend = mix(drive.bend, (part.baseSpec.restBendDeg ?? 0) * DEG, k);
        }
        // Overhead and mouth art enters lowered and foreshortened, then swings to its drawn pose.
        let reach = 1;
        let swapFade = 1;
        if (armAlt && part.pose === "up") {
          const enter = 1 - smoothstep(OPEN_PALM_SWAP, 1, overhead);
          own = armAlt.raise + overheadSwing * (far ? -1 : 1) + (far ? OVERHEAD_FAR_ENTER_DEG : outward ? -OVERHEAD_NEAR_ENTER_DEG : OVERHEAD_NEAR_ENTER_DEG) * DEG * enter;
          reach = 1 - ARM_FORESHORTEN * enter;
        } else if (armAlt && part.alts.hold && isCupArm(part.pose)) {
          // The drawn cup arms, as drawn: breathing at rest, tipped at the lips. On the way up (and down) the lips
          // drawing crossfades in over the rest drawing; neither moves, each stays where it is drawn.
          const settle = 1.5 * Math.sin(ic * 1.6) * motion * (1 - cupLift);
          const turn = (settle - SIP_TIP_DEG * cupTip) * DEG;
          own = armAlt.raise + turn;
          const next = cupPick?.next ? part.alts[cupPick.next] : undefined;
          if (ghost && cupPick?.next && next) {
            const fade = crossfade(cupPick.w);
            ghostAlt = next;
            ghost.pose = cupPick.next;
            ghost.fade = fade.to;
            ghost.posed.copyFrom(m).translate(next.spec.offset.x, next.spec.offset.y).rotate(next.raise + turn).scale(next.spec.scale, next.spec.scale);
            swapFade = fade.from;
          }
        } else if (armAlt && part.pose === "mouth") {
          const enter = 1 - smoothstep(OPEN_PALM_SWAP, 1, yawnE);
          own = armAlt.raise + MOUTH_ENTER_DEG * DEG * enter;
          reach = 1 - ARM_FORESHORTEN * 0.5 * enter;
        } else if (part.alts.up || part.alts.mouth) {
          reach = 1 - ARM_FORESHORTEN * smoothstep(0.2, OPEN_PALM_SWAP, Math.max(part.alts.up ? overhead : 0, part.alts.mouth ? yawnE * 0.5 : 0));
        }
        const hold = part.alts.hold;
        if (ghost && hold && part.pose === null && !far && takeCup > 0 && overhead < 0.2) {
          const settle = 1.5 * Math.sin(ic * 1.6) * motion;
          const fade = crossfade(takeCup);
          ghostAlt = hold;
          ghost.pose = "hold";
          ghost.fade = fade.to;
          ghost.posed.copyFrom(m).translate(hold.spec.offset.x, hold.spec.offset.y).rotate(hold.raise + settle * DEG).scale(hold.spec.scale, hold.spec.scale);
          swapFade = fade.from;
        }
        if (swapFade !== part.swapFade) {
          part.swapFade = swapFade;
          this.syncPartOpacity(part);
        }
        m.translate(p.offset.x, p.offset.y).rotate(own);
        if (reach < 1) m.scale(1, reach);
      } else if (name === "tail") {
        own = tailWag;
        m.translate(p.offset.x, p.offset.y).rotate(own);
        drive.bend = this.tail.value * 0.9 + 10 * DEG * flickE * side;
        drive.wave = tailWave * (1 + 1.4 * flickE);
        drive.phase = this.tailPhase;
        drive.waveK = P.tailWaveK;
      } else if (name === "wingFar" || name === "wingNear") {
        own = name === "wingFar" ? -wingFlap * 0.8 : wingFlap;
        m.translate(p.offset.x, p.offset.y).rotate(own);
        drive.flex = clamp(-this.wingVel * 0.05, -0.35, 0.35) * (name === "wingFar" ? -0.8 : 1) + 0.25 * wingStretchE;
        drive.wave = 1.6 * DEG * sway * motion;
        drive.phase = this.clothPhase;
        drive.waveK = 0.6;
      } else if (!part.parent) {
        m.translate(p.offset.x, p.offset.y);
      }
      if (name === "backHair" || (name === "head" && isBack)) {
        drive.bend = hairSway * 1.4;
        drive.wave = (2.2 * sway + 4 * walkW + 2 * celebrateW) * DEG * motion;
        drive.phase = this.hairPhase;
        drive.waveK = 0.8;
      } else if (name === "torso") {
        drive.sway = hemSway;
        drive.flutter = hemFlutter;
        drive.phase = this.clothPhase;
        drive.breath = 0.016 * idleBreath * breathAmp * still;
      }
      part.ownRot = own;
      // Declared quad size (texture-size independent: fallbacks and real WebPs pose identically).
      const tw = p.width;
      const th = p.height;
      part.posedPreScale.copyFrom(m);
      m.scale(p.scale, p.scale);
      const activeDeformer = part.pose ? null : part.deformer;
      if (activeDeformer) activeDeformer.apply(drive);
      this.writePartMatrix(part.mesh, m, tw, th, p.pivot.x, p.pivot.y, this.liveZ(part));
      if (part.parent) {
        // An open, waving palm cannot hold a prop: fade it out before the swap and never show it while
        // the open-palm variant is up (no-op when the parent has no loaded open-palm art). A busy hand puts it away.
        const lifts = part.parent.alts.open ?? part.parent.alts.up;
        const fade = part.parent.pose ? 0 : lifts ? heldPropFade : stowFade;
        if (fade !== part.propFade) {
          part.propFade = fade;
          this.syncPartOpacity(part);
        }
      }
      const visible = (p.hideWhenWalkWeightGt === null || walkW <= p.hideWhenWalkWeightGt) && part.propFade > 0.01;
      part.mesh.visible = visible;
      if (!visible) continue;
      // Exact body-local AABB: every deformed vertex, or the 4 rotated/scaled quad corners.
      const { a, b, c, d, tx, ty } = m;
      const px0 = p.pivot.x * tw;
      const py0 = p.pivot.y * th;
      if (activeDeformer && activeDeformer.isDeformed) {
        const pos = activeDeformer.livePositions;
        const n = activeDeformer.vertices;
        for (let i = 0; i < n; i += 1) {
          const lx = (pos[i * 3]! + 0.5) * tw - px0;
          const ly = (0.5 - pos[i * 3 + 1]!) * th - py0;
          const x = a * lx + c * ly + tx;
          const y = b * lx + d * ly + ty;
          if (x < minX) minX = x;
          if (x > maxX) maxX = x;
          if (y < minY) minY = y;
          if (y > maxY) maxY = y;
        }
      } else {
        for (let corner = 0; corner < 4; corner += 1) {
          const lx = (corner & 1 ? tw : 0) - px0;
          const ly = (corner & 2 ? th : 0) - py0;
          const x = a * lx + c * ly + tx;
          const y = b * lx + d * ly + ty;
          if (x < minX) minX = x;
          if (x > maxX) maxX = x;
          if (y < minY) minY = y;
          if (y > maxY) maxY = y;
        }
      }
    }
    if (ghost && ghostAlt) {
      // The cup drawing crossfading in counts as part of the body too.
      const { a, b, c, d, tx, ty } = ghost.posed;
      const g = ghostAlt.spec;
      for (let corner = 0; corner < 4; corner += 1) {
        const lx = ((corner & 1 ? 1 : 0) - g.pivot.x) * g.width;
        const ly = ((corner & 2 ? 1 : 0) - g.pivot.y) * g.height;
        const x = a * lx + c * ly + tx;
        const y = b * lx + d * ly + ty;
        if (x < minX) minX = x;
        if (x > maxX) maxX = x;
        if (y < minY) minY = y;
        if (y > maxY) maxY = y;
      }
    }
    if (minX <= maxX && minY <= maxY) {
      this.bodyLocalBounds.minX = minX;
      this.bodyLocalBounds.minY = minY;
      this.bodyLocalBounds.maxX = maxX;
      this.bodyLocalBounds.maxY = maxY;
      this.bodyLocalBounds.valid = true;
    } else {
      this.bodyLocalBounds.valid = false;
    }
    this.layoutHeldCup(ghostAlt);
    this.layoutOverlays();
  }

  /**
   * The drawn cup arm for `lift` (0 at rest, 1 at the lips); `null` without the rest drawing. In between, the drawing
   * at the lips (`sipArm`) crossfades in over the rest drawing (`holdArm`) with the lift.
   */
  private pickCupArm(alts: Readonly<Partial<Record<ArmPose, ArmAlt>>>, lift: number): CupPick | null {
    if (!alts.hold) return null;
    const w = alts.sip ? clamp(lift, 0, 1) : 0;
    if (w >= 1) return { pose: "sip", next: null, w: 0 };
    return { pose: "hold", next: w > 0 ? "sip" : null, w };
  }

  /**
   * The mouth-bent forearm in front of the face and the cup drawing crossfading in over the near arm (`next`).
   */
  private layoutHeldCup(next: ArmAlt | null): void {
    const arm = this.turn.back ? undefined : this.front.find((p) => p.name === "armNear");
    const headZ = this.headZ();
    const ghost = this.cupGhost;
    const ghostShown = ghost !== null && next !== null && arm !== undefined && arm.mesh.visible && ghost.fade * this.bodyOpacity > 0.01;
    if (ghost) {
      ghost.mesh.visible = ghostShown;
      if (!ghostShown) ghost.pose = null;
    }
    if (ghost && ghostShown && next) {
      // Above the near arm (or the head, as the drawing asks), the same grade and tint, its own fade.
      if (ghost.materials.cutout.map !== next.texture) {
        ghost.materials.cutout.map = next.texture;
        ghost.materials.cutout.needsUpdate = true;
        ghost.materials.edge.map = next.texture;
        ghost.materials.edge.needsUpdate = true;
      }
      ghost.materials.cutout.color.copy(arm.materials.cutout.color);
      ghost.materials.edge.color.copy(arm.materials.edge.color);
      const opacity = ghost.fade * this.bodyOpacity;
      ghost.materials.cutout.visible = opacity >= 0.999;
      ghost.materials.edge.opacity = opacity;
      ghost.edgeOnly.value = opacity >= 0.999 ? 1 : 0;
      ghost.z = (next.inFront ? headZ + this.zStep * 0.65 : arm.z) + this.zStep * 0.05;
      const split = this.frontArms.find((front) => front.pose === ghost.pose);
      const quad = split && opacity < 0.999 ? split.rest : this.geometry;
      if (ghost.mesh.geometry !== quad) {
        ghost.mesh.geometry = quad;
        ghost.edge.geometry = quad;
      }
      this.writePartMatrix(ghost.mesh, ghost.posed, next.spec.width, next.spec.height, next.spec.pivot.x, next.spec.pivot.y, ghost.z);
    }
    for (const front of this.frontArms) {
      const show = arm !== undefined && arm.pose === front.pose && arm.mesh.visible;
      front.mesh.visible = show;
      if (show) this.writePartMatrix(front.mesh, arm.posed, arm.spec.width, arm.spec.height, arm.spec.pivot.x, arm.spec.pivot.y, headZ + this.zStep * 0.7);
      if (front.ghost) {
        const ghostFront = ghostShown && ghost !== null && ghost.pose === front.pose && next !== null;
        front.ghost.mesh.visible = ghostFront;
        if (ghostFront) this.writePartMatrix(front.ghost.mesh, ghost.posed, next.spec.width, next.spec.height, next.spec.pivot.x, next.spec.pivot.y, headZ + this.zStep * 0.72);
      }
    }
    if (arm && this.armNearGeometry) {
      // A translucent split drawing leaves its front part to the piece over the head, so no pixel blends twice.
      const split = this.frontArms.find((front) => front.pose === arm.pose);
      const quad = split && this.bodyOpacity * arm.propFade * arm.swapFade < 0.999 ? split.rest : this.armNearGeometry;
      if (arm.mesh.geometry !== quad) {
        arm.mesh.geometry = quad;
        arm.edge.geometry = quad;
      }
    }
  }

  /**
   * Hand socket: the child rides on the parent's posed (and deformed) socket point, inheriting
   * `followRotation` of the parent's own swing + joint flex (the book stays level-ish in the hand).
   */
  private attachToSocket(part: PartView, parent: PartView, m: Affine2D): void {
    const p = part.spec;
    const parentSpec = parent.spec;
    const socket = p.socket ?? { x: parentSpec.pivot.x, y: parentSpec.pivot.y };
    let sx = socket.x * parentSpec.width;
    let sy = socket.y * parentSpec.height;
    let flex = 0;
    const parentDeformer = parent.pose ? null : parent.deformer;
    if (parentDeformer) {
      const q = parentDeformer.mapPoint(sx, sy, this.scratchPoint);
      sx = q.x;
      sy = q.y;
      flex = q.angle;
    }
    const unfollow = (1 - p.followRotation) * (parent.ownRot + flex);
    const ps = parentSpec.scale;
    m.copyFrom(parent.posedPreScale)
      .translate(
        (sx - parentSpec.pivot.x * parentSpec.width) * ps,
        (sy - parentSpec.pivot.y * parentSpec.height) * ps,
      )
      .rotate(flex - unfollow)
      .translate(p.offset.x, p.offset.y);
  }

  /**
   * Lift a y-down rig affine (pre-scaled to rig px) onto the y-up billboard plane: the unit quad
   * `[-½, ½]²` maps to the pivot-anchored `tw × th` rect, then through `m` with y flipped.
   */
  private writePartMatrix(mesh: Mesh, m: Affine2D, tw: number, th: number, px: number, py: number, z: number): void {
    const { a, b, c, d, tx, ty } = m;
    const ox = a * tw * (0.5 - px) + c * th * (0.5 - py) + tx;
    const oy = -(b * tw * (0.5 - px) + d * th * (0.5 - py) + ty);
    mesh.matrix.set(a * tw, -c * th, 0, ox, -b * tw, d * th, 0, oy, 0, 0, 1, z, 0, 0, 0, 1);
    mesh.matrixWorldNeedsUpdate = true;
  }

  /**
   * Posed silhouette rectangle on the billboard, in `px`-group coordinates (y-up, mirrored by
   * facing, including lift). `null` before the first pose.
   */
  billboardBounds(): { x0: number; y0: number; x1: number; y1: number } | null {
    const b = this.bodyLocalBounds;
    if (!b.valid) {
      const halfW = Math.max(18, this.headTopPx * 0.55);
      return { x0: -halfW, y0: 0, x1: halfW, y1: this.headTopPx };
    }
    const sx = this.body.scale.x;
    const sy = this.body.scale.y;
    const lift = this.body.position.y;
    return {
      x0: Math.min(b.minX * sx, b.maxX * sx),
      x1: Math.max(b.minX * sx, b.maxX * sx),
      y0: lift - b.maxY * sy,
      y1: lift - b.minY * sy,
    };
  }

  /** World point at `px`-local `(x, y)` on the billboard (call after the scene's matrices update). */
  billboardToWorld(x: number, y: number, out: Vector3): Vector3 {
    return this.px.localToWorld(out.set(x, y, 0));
  }

  // ── drag ──────────────────────────────────────────────────────────────────

  private poseDrag(input: RigFrameInput): void {
    this.dragRoot.position.set(0, this.dragHangPx, 0);
    const swing = this.pendulum.step(input.dt, input.freezeSprings);
    // Dangling wiggle: a lazy kick of the legs layered on the pendulum (none under reduced motion).
    const wiggle = input.reduceMotion ? 0 : 2.6 * DEG * Math.sin(this.sparkleTime * TAU * 1.15) * (1 - Math.abs(swing) / 0.55);
    // 2D rotation is clockwise on a y-down screen: negate on the y-up billboard.
    this.dragPivot.rotation.z = -(swing + wiggle);
    const st = this.dragStretch.value;
    this.dragPivot.scale.set(1 - 0.5 * st, 1 + st, 1);
    const material = this.dragMesh.material;
    const opacity = smoothstep(0, 0.6, this.dragBlend);
    if (Math.abs(material.opacity - opacity) > 1e-4) material.opacity = opacity;
  }

  // ── expressions (Phase 4 hooks) ─────────────────────────────────────────

  private updateExpressions(input: RigFrameInput): void {
    const mw = this.moodWeights;
    let target: EmotionKey | null = null;
    if (input.dragging) target = "alert";
    else if (mw.idle_sleeping > 0.5 && this.walkWeight < 0.5) target = "sleep";
    else if (this.celebrateT > 0) target = "happy";
    else if (mw.awaiting_approval > 0.5) target = "alert";
    else if (this.emotes.expression) target = this.emotes.expression;
    else if (Math.max(this.gestures.weight("yawn"), this.gestures.weight("stretch")) > 0.35) target = "sleep";
    // Eyes close while the cup is tipped at the lips.
    else if (this.sipTip > 0.4) target = "sleep";
    else if (this.workWeight > 0.5 && mw.running_turn > 0.5) target = "focused";
    this.expressions.update(input.dt, target, input.reduceMotion);
  }

  /** Eye patches follow the posed head; only the dominant emotion (or a blink) shows. */
  private layoutOverlays(): void {
    if (this.overlays.length === 0) return;
    const head = this.front.find((p) => p.name === "head");
    const show = !this.turn.back && head !== undefined && head.mesh.visible;
    const weights = this.expressions.weights;
    // Dominant emotion, found in place (no per-frame allocation).
    let dominantKey: RigExpressionKey | null = null;
    let dominantWeight = 0.01;
    for (const key of EMOTION_ORDER) {
      if (weights[key] > dominantWeight) {
        dominantKey = key;
        dominantWeight = weights[key];
      }
    }
    const blink = weights.blink;
    const z = this.overlayZ();
    for (const overlay of this.overlays) {
      let opacity = 0;
      if (show) {
        if (overlay.key === "blink") opacity = clamp((blink - 0.25) / 0.35, 0, 1);
        else if (dominantKey === overlay.key) opacity = blink > 0.6 && this.hasBlinkOverlay ? 0 : dominantWeight;
      }
      opacity *= this.bodyOpacity;
      overlay.opacity = opacity;
      overlay.mesh.visible = opacity > 0.01;
      if (!overlay.mesh.visible || !head) continue;
      const left = this.turn.facing < 0 && head.leftTexture !== null;
      const texture = left && overlay.leftTexture ? overlay.leftTexture : overlay.texture;
      if (overlay.materials.cutout.map !== texture) {
        overlay.materials.cutout.map = texture;
        overlay.materials.edge.map = texture;
        overlay.materials.cutout.needsUpdate = true;
        overlay.materials.edge.needsUpdate = true;
      }
      const rect = left && overlay.spec.leftRect ? overlay.spec.leftRect : overlay.spec.rect;
      const hs = head.spec;
      const m = this.mOverlay
        .copyFrom(head.posed)
        .translate(rect.x + overlay.spec.offset.x - hs.pivot.x * hs.width, rect.y + overlay.spec.offset.y - hs.pivot.y * hs.height);
      this.writePartMatrix(overlay.mesh, m, rect.w, rect.h, 0, 0, z);
      const translucent = opacity < 0.999;
      overlay.materials.cutout.visible = !translucent;
      overlay.materials.edgeOnlyUniform.value = translucent ? 0 : 1;
      overlay.materials.edge.opacity = opacity;
    }
  }

  private get hasBlinkOverlay(): boolean {
    return this.overlays[0]?.key === "blink";
  }

  /** Overlay opacities by expression key (tests: no overlays = empty). */
  overlayOpacities(): Partial<Record<RigExpressionKey, number>> {
    const out: Partial<Record<RigExpressionKey, number>> = {};
    for (const overlay of this.overlays) out[overlay.key] = overlay.opacity;
    return out;
  }

  // ── state FX (halo, sparkles, Zzz) ────────────────────────────────────────

  private drawFx(input: RigFrameInput): void {
    const mw = this.moodWeights;
    const motion = input.reduceMotion ? 0 : 1;
    const k = this.scale / 0.49;

    const alertW = mw.awaiting_approval;
    const showHalo = alertW > 0.02 && !input.dragging;
    this.haloRing.visible = showHalo;
    this.haloFill.visible = showHalo;
    if (showHalo) {
      const pulse = motion ? 0.6 + 0.4 * Math.sin(this.idleClock * 4.5) : 0.8;
      const s = 0.92 + 0.12 * pulse;
      this.haloRing.scale.set(s, s, 1);
      this.haloRing.material.opacity = 0.85 * alertW * pulse;
      this.haloFill.material.opacity = 0.22 * alertW * pulse;
    }

    const cheerRemain = this.celebrateT > 0 && this.celebrateT <= CELEBRATION_DURATION_S ? this.celebrateT : 0;
    const celebrating = cheerRemain > 0;
    const sparkling = !celebrating && this.emotes.active === "sparkle" && !input.dragging;
    const p = celebrating ? 1 - cheerRemain / CELEBRATION_DURATION_S : sparkling ? this.emotes.progress : 0;
    const fade = Math.sin(Math.PI * clamp(p, 0, 1));
    const cy = this.headTopPx * 0.55 + this.liftPx;
    this.sparkles.forEach((sparkle, i) => {
      const show = (celebrating || sparkling) && (!input.reduceMotion || i === 0);
      sparkle.visible = show;
      if (!show) return;
      if (input.reduceMotion) {
        sparkle.position.set(0, cy, this.fxZ);
        sparkle.scale.setScalar(this.headTopPx * 1.24);
        sparkle.material.color.setHex(this.palette.goldHi);
        sparkle.material.opacity = 0.22 * fade;
        return;
      }
      const radius = this.headTopPx * (0.5 + 0.25 * p);
      const a = (i * TAU) / 8 + this.sparkleTime * 2.2;
      const size = (5 + 2 * Math.sin(this.sparkleTime * 10 + i)) * k * 4.2;
      sparkle.position.set(Math.cos(a) * radius, cy - Math.sin(a) * radius * 0.6, this.fxZ);
      sparkle.rotation.z = -this.sparkleTime * 3;
      sparkle.scale.setScalar(size);
      sparkle.material.color.setHex(i % 2 === 0 ? this.palette.goldHi : this.palette.rose);
      sparkle.material.opacity = fade;
    });

    const sleepW = mw.idle_sleeping;
    const visibilityAlpha = clamp(input.visibilityAlpha ?? 1, 0, 1);
    const showZzz = sleepW > 0.3 && !input.dragging && this.walkWeight < 0.3 && visibilityAlpha > 0.05;
    this.zzz.forEach((z, i) => {
      z.visible = showZzz;
      if (!showZzz) return;
      const t = motion ? frac(this.idleClock / 2.4 + i / 3) : 0.15 + i * 0.28;
      z.position.set(14 * k + t * 16 * k, this.headTopPx - 6 + t * 32 * k, this.fxZ);
      z.material.opacity = Math.sin(t * Math.PI) * clamp((sleepW - 0.3) / 0.5, 0, 1) * visibilityAlpha;
      z.scale.setScalar(((13 + i * 4) / 0.8) * k);
    });
  }
}
