/**
 * Unit tests for CrossPet character rigging, Phase 0-4 upgrades:
 * - Phase 0: smooth mood phase continuity (zero jump/snap across mood switches), Claude book
 *   hand-socket transform, production rigs.json pivot/zOrder calibration, farLimbTint wiring,
 * - Phase 1: theme x mood character lighting & dynamic lantern rim light sampling,
 * - Phase 2: CPU-deformed mesh bounds (AABB containment) & raycast/UV hit-testing parity,
 * - Phase 3: squash-turn midpoint swap, anticipation/follow-through, seeded idle gestures,
 *   personality profiles, drag crossfade,
 * - Phase 4: blink & expression state machine transitions, reduced-motion freeze, and graceful
 *   optional eye-patch overlay hooks,
 * - Final calibration: eye patches share the head's exact grade with zero rim light, Claude's book
 *   hands off cleanly around the open-palm wave, every hand stays in front of its shoulder with the
 *   raised palm lifted ahead of the chest clear of the eyes, all 9 theme x mood grades stay luminous (never muddy / sticker-pop), and the lamp rim light
 *   stays continuous while characters walk.
 */
import type { CampusSnapshot, DerivedAnimationState } from "@acr/shared-types";
import {
  BufferGeometry,
  DataTexture,
  EqualStencilFunc,
  Mesh,
  NotEqualStencilFunc,
  Raycaster,
  ReplaceStencilOp,
  RGBAFormat,
  ShaderMaterial,
  UnsignedByteType,
  Vector3,
  type MeshBasicMaterial,
  type WebGLProgramParametersWithUniforms,
  type WebGLRenderer,
} from "three";

import type { AssetPackLoader } from "./AssetPackLoader";
import { BUNDLED_RIGS, getFurnitureManifest } from "./assetPacks";
import { CharacterLayer } from "./CharacterLayer";
import { nearestFreeFloorPoint } from "./dragLanding";
import { DEFAULT_ISO } from "./IsoMath";
import { LightingRig } from "./LightingRig";
import { resolveCampusPalette } from "./palette";
import { indexScene, resolveRigFamily, type SeatHome } from "./sceneModel";
import { seedProjects, seedSeats } from "../services/demo/seedCampus";
import {
  EYE_OVERLAY_RIM_SCALE,
  OPEN_PALM_PROP_FADE_START,
  OPEN_PALM_SWAP,
  RAISE_NEAR_DEG,
  RAISE_REACH_DEG,
  RigAnimator,
  type RigAnimatorOptions,
  type RigFrameInput,
  type RigTextureSource,
} from "./RigAnimator";
import {
  BLINK_MAX_GAP_S,
  BLINK_MIN_GAP_S,
  ExpressionStateMachine,
  IdleGestureScheduler,
  RIG_EMOTES,
  TURN_DURATION_S,
  TURN_MIN_SCALE_X,
  TurnTransition,
  visitKindForAsset,
  type RigEmote,
} from "./RigChoreography";
import { createDeformDrive, PartDeformer } from "./RigDeform";
import { DEG } from "./SpringPhysics";
import {
  createNeutralLightSample,
  type CharacterLightSample,
  type GuildTheme,
  type LightingMood,
  type RigCharacterSpec,
  type RigDeformSpec,
  type RigManifest,
} from "./types";
import {
  characterMaterials,
  createCharacterShadeUniforms,
  FOCUS_STENCIL,
  getTransparentSortKey,
  pxPerUnit,
  spriteArtMaterials,
  SpriteQuad,
} from "./world3d";

function assert(condition: boolean, message: string): asserts condition {
  if (!condition) {
    throw new Error(`rigAnimator.test.ts assertion failed: ${message}`);
  }
}

function makeStubTexture(): DataTexture {
  const data = new Uint8Array([255, 255, 255, 255]);
  const tex = new DataTexture(data, 1, 1, RGBAFormat, UnsignedByteType);
  tex.needsUpdate = true;
  return tex;
}

function makeStubLoader(nonFallbackFiles: ReadonlySet<string> = new Set()): RigTextureSource {
  const cache = new Map<string, DataTexture>();
  const get = (key: string): DataTexture => {
    let tex = cache.get(key);
    if (!tex) {
      tex = makeStubTexture();
      cache.set(key, tex);
    }
    return tex;
  };
  return {
    getTexture: (file) => get(file),
    utilityTexture: (key) => get(`utility:${key}`),
    isFallback: (file) => !nonFallbackFiles.has(file),
  };
}

function baseFrame(overrides: Partial<RigFrameInput> = {}): RigFrameInput {
  return {
    dt: 1 / 60,
    moving: false,
    screenVx: 0,
    screenSpeed: 0,
    station: null,
    mood: "ready_hot",
    dragging: false,
    reduceMotion: false,
    freezeSprings: false,
    visit: null,
    ...overrides,
  };
}

function createRig(
  manifest: RigManifest,
  charId: string,
  loader: RigTextureSource = makeStubLoader(),
  specOverride?: (spec: RigCharacterSpec) => RigCharacterSpec,
  options: RigAnimatorOptions = {},
): RigAnimator {
  const rawSpec = manifest.characters[charId];
  assert(rawSpec !== undefined, `missing character "${charId}" in rigs.json`);
  const spec = specOverride ? specOverride(rawSpec) : rawSpec;
  const palette = resolveCampusPalette();
  const ppu = pxPerUnit(DEFAULT_ISO);
  return new RigAnimator(spec, manifest.kinematics, loader, manifest.kinematics.scales.lead, palette, ppu, {
    seed: `test-${charId}`,
    ...options,
  });
}

/** Every Phase 4 sprite of a character (eye patches incl. `*_left`, arm variants) as loaded files. */
function phase4Files(spec: RigCharacterSpec): Set<string> {
  const files = new Set<string>();
  for (const expr of Object.values(spec.expressions)) {
    if (!expr) continue;
    files.add(expr.src);
    if (expr.leftSrc) files.add(expr.leftSrc);
  }
  for (const arm of Object.values(spec.armVariants)) {
    if (arm) files.add(arm.file);
  }
  return files;
}

/** The same without the overhead and mouth art, as a pack that only ships the open palm. */
function openPalmFiles(spec: RigCharacterSpec): Set<string> {
  const files = phase4Files(spec);
  for (const key of ["raisedArmNear", "raisedArmFar", "raisedBackArmNear", "raisedBackArmFar", "mouthArm"] as const) {
    const arm = spec.armVariants[key];
    if (arm) files.delete(arm.file);
  }
  return files;
}

interface CompiledShaderStub {
  uniforms: Record<string, { value: unknown }>;
  fragmentShader: string;
  vertexShader: string;
}

/** Run a material's `onBeforeCompile` on a minimal shader stub (no WebGL context needed). */
function compileShaderStub(material: MeshBasicMaterial): CompiledShaderStub {
  const stub: CompiledShaderStub = { uniforms: {}, fragmentShader: "#include <map_fragment>\n", vertexShader: "" };
  material.onBeforeCompile(stub as unknown as WebGLProgramParametersWithUniforms, null as unknown as WebGLRenderer);
  return stub;
}

/** Apply a posed y-down rig affine to a pivot-relative texture point. */
function applyPosed(m: { a: number; b: number; c: number; d: number; tx: number; ty: number }, x: number, y: number): { x: number; y: number } {
  return { x: m.a * x + m.c * y + m.tx, y: m.b * x + m.d * y + m.ty };
}

function srgbFromLinear(v: number): number {
  return v <= 0.0031308 ? 12.92 * v : 1.055 * Math.pow(v, 1 / 2.4) - 0.055;
}

function testManifestCalibrationAndPersonalities(manifest: RigManifest): void {
  const gemini = manifest.characters.gemini;
  const claude = manifest.characters.claude;
  const gpt = manifest.characters.gpt;
  const grok = manifest.characters.grok;
  const deepseek = manifest.characters.deepseek;
  assert(gemini !== undefined && claude !== undefined && gpt !== undefined && grok !== undefined && deepseek !== undefined, "all 5 CrossPets must exist");
  // DeepSeek's whale tail lies over her hair tips in front (as in her CrossPet art) and, like every tail, behind backTorso.
  assert(deepseek.front.parts.tail?.deform?.kind === "tail" && deepseek.back.parts.tail?.deform?.kind === "tail", "deepseek whale tail deformers expected");
  assert(
    deepseek.front.zOrder.indexOf("backHair") < deepseek.front.zOrder.indexOf("tail") && deepseek.front.zOrder.indexOf("tail") < deepseek.front.zOrder.indexOf("torso"),
    "deepseek front tail draws over the back hair, behind the body",
  );
  assert(deepseek.back.zOrder.indexOf("tail") < deepseek.back.zOrder.indexOf("torso"), "deepseek back tail must draw behind backTorso");

  // Phase 0: back-view zOrder tucks tails and the far wing behind backTorso. The near wing grows from the back that faces the viewer.
  assert(
    gemini.back.zOrder.indexOf("tail") < gemini.back.zOrder.indexOf("torso"),
    "gemini back tail must draw behind backTorso",
  );
  assert(
    gpt.back.zOrder.indexOf("tail") < gpt.back.zOrder.indexOf("torso") &&
      gpt.back.zOrder.indexOf("wingFar") < gpt.back.zOrder.indexOf("torso"),
    "gpt back tail and far wing must draw behind backTorso",
  );
  assert(
    gpt.back.zOrder.indexOf("wingNear") > gpt.back.zOrder.indexOf("torso") &&
      gpt.back.zOrder.indexOf("wingNear") < gpt.back.zOrder.indexOf("head"),
    "gpt back near wing must draw on the back, behind the head",
  );

  // Phase 0: Claude book attached to armNear hand socket.
  const book = claude.front.parts.book;
  assert(book !== undefined, "claude front book missing");
  assert(book.parentPart === "armNear", `expected claude book parentPart="armNear", got ${String(book.parentPart)}`);
  assert(book.socket !== null, "claude book must define a hand socket");

  // Phase 2: seated knee fold + deformers configured.
  assert(manifest.kinematics.seatedAdjustments.front.kneeFoldDeg >= 40, "front seated kneeFoldDeg must be active");
  assert(gemini.front.parts.tail?.deform?.kind === "tail", "gemini tail deformer expected");
  assert(gemini.front.parts.backHair?.deform?.kind === "hair", "gemini backHair deformer expected");
  assert(gpt.front.parts.wingNear?.deform?.kind === "wing", "gpt wing deformer expected");
  assert(claude.front.parts.torso?.deform?.kind === "cloth", "claude torso cloth deformer expected");
  assert(claude.front.parts.legNear?.deform?.kind === "knee", "claude legNear knee deformer expected");
  assert(claude.front.parts.armNear?.deform?.kind === "elbow", "claude armNear elbow deformer expected");

  // Phase 3: distinct per-character personality profiles.
  assert(gemini.personality.tempo > claude.personality.tempo, "gemini tempo should exceed claude");
  assert(gemini.personality.bounce > gpt.personality.bounce, "gemini bounce should exceed gpt");
  assert(gpt.personality.tailMass > gemini.personality.tailMass, "gpt dragon tailMass should exceed gemini cat tail");
  assert(gpt.personality.wingStretchEveryS > 0, "gpt should schedule occasional wing stretches");
  assert(gpt.personality.postureDeg < 0, "gpt should have poised upright posture");
}

/** DeepSeek is opt-in: unknown families keep the look they hashed to before she joined, and only a whole-word match picks her. */
function testRigFamilyFallbackStability(manifest: RigManifest): void {
  // Snapshot of the hash over the pre-DeepSeek pool (gemini, claude, gpt, grok); a new opt-in rig must never move these.
  const before: Record<string, string> = {
    "mistral-large": "claude",
    "llama-3.3-70b": "grok",
    "qwen3-coder": "grok",
    "kimi-k2": "grok",
    "glm-4.6": "gemini",
    notdeepseek: "gemini",
    robot: "grok",
  };
  for (const [family, rig] of Object.entries(before)) {
    const got = resolveRigFamily(family, manifest);
    assert(got === rig, `unknown family ${family} keeps rig ${rig}, got ${got}`);
  }
  for (let i = 0; i < 200; i += 1) {
    assert(resolveRigFamily(`unknown-model-${i}`, manifest) !== "deepseek", "the hash fallback never hands out DeepSeek");
  }
  for (const family of ["deepseek", "deepseek-chat", "openrouter/deepseek/deepseek-v3"]) {
    assert(resolveRigFamily(family, manifest) === "deepseek", `${family} resolves to the DeepSeek rig`);
  }
}

function testSmoothMoodPhaseContinuity(manifest: RigManifest): void {
  const rig = createRig(manifest, "gemini");
  const moods: DerivedAnimationState[] = ["idle_sleeping", "ready_hot", "running_turn", "awaiting_approval", "idle_sleeping"];
  const dt = 1 / 60;
  // Warm up in initial mood.
  for (let i = 0; i < 30; i += 1) rig.update(baseFrame({ dt, mood: moods[0] }));
  let prev = rig.probe();

  for (const mood of moods) {
    for (let i = 0; i < 20; i += 1) {
      rig.update(baseFrame({ dt, mood }));
      const cur = rig.probe();
      // Continuous phase accumulator wraps mod 1, never jumps backward or skips more than dt / minPeriod.
      let dPhase = cur.breathPhase - prev.breathPhase;
      if (dPhase < -0.5) dPhase += 1;
      assert(dPhase > 0 && dPhase < 0.04, `breathPhase discontinuity on mood=${mood}: delta=${dPhase.toFixed(5)}`);
      // Continuous breath sine wave: |sin(2pi*p1) - sin(2pi*p0)| must stay small across mood switches.
      assert(
        Math.abs(cur.breath - prev.breath) < 0.12,
        `breath wave jump on mood=${mood}: delta=${Math.abs(cur.breath - prev.breath).toFixed(4)}`,
      );
      // Sway amplitude blends exponentially instead of snapping 1.6 -> 0.35 in one frame.
      assert(
        Math.abs(cur.swayAmp - prev.swayAmp) < 0.14,
        `swayAmp snapped on mood=${mood}: ${prev.swayAmp.toFixed(3)} -> ${cur.swayAmp.toFixed(3)}`,
      );
      prev = cur;
    }
  }
  rig.destroy();
}

function testClaudeBookHandAttachment(manifest: RigManifest): void {
  const rig = createRig(manifest, "claude");
  const dt = 1 / 60;

  const measureSocketDistance = (): { bookX: number; bookY: number; err: number } => {
    const arm = rig.partPose("armNear");
    const book = rig.partPose("book");
    assert(arm !== null && book !== null, "claude armNear and book must be present in front view");
    assert(book.spec.socket !== null, "book must have socket");
    let sx = book.spec.socket.x * arm.spec.width;
    let sy = book.spec.socket.y * arm.spec.height;
    let flex = 0;
    if (arm.deformer) {
      const q = arm.deformer.mapPoint(sx, sy, { x: 0, y: 0, angle: 0 });
      sx = q.x;
      sy = q.y;
      flex = q.angle;
    }
    const lx = sx - arm.spec.pivot.x * arm.spec.width;
    const ly = sy - arm.spec.pivot.y * arm.spec.height;
    const handX = arm.posed.a * lx + arm.posed.c * ly + arm.posed.tx;
    const handY = arm.posed.b * lx + arm.posed.d * ly + arm.posed.ty;
    // Book pivot sits at hand + rotated offset (roughly offset length away from hand socket).
    const dx = book.posed.tx - handX;
    const dy = book.posed.ty - handY;
    const dist = Math.hypot(dx, dy);
    const expected = Math.hypot(book.spec.offset.x, book.spec.offset.y);
    return { bookX: book.posed.tx, bookY: book.posed.ty, err: Math.abs(dist - expected) + Math.abs(flex) * 0 };
  };

  // Pose 1: standing rest.
  for (let i = 0; i < 20; i += 1) rig.update(baseFrame({ dt, mood: "ready_hot" }));
  const rest = measureSocketDistance();
  assert(rest.err < 0.75, `book detached from hand socket at rest: err=${rest.err.toFixed(3)}`);

  // Pose 2: reading at station (arm lifts up and flexes elbow).
  for (let i = 0; i < 40; i += 1) {
    rig.update(baseFrame({ dt, mood: "running_turn", station: { seatedPose: true, workStyle: "reading" } }));
  }
  const reading = measureSocketDistance();
  assert(reading.err < 0.75, `book detached from hand socket while reading: err=${reading.err.toFixed(3)}`);
  assert(
    Math.hypot(reading.bookX - rest.bookX, reading.bookY - rest.bookY) > 12,
    "book should move noticeably with the arm when reading instead of floating at chest",
  );

  // Pose 3: cheering (arm lifted in front of the chest).
  rig.triggerCelebration();
  for (let i = 0; i < 35; i += 1) rig.update(baseFrame({ dt, mood: "ready_hot" }));
  const cheer = measureSocketDistance();
  assert(cheer.err < 0.75, `book detached from hand socket while cheering: err=${cheer.err.toFixed(3)}`);
  assert(cheer.bookY < rest.bookY - 25, "book should lift with the raised hand when cheering");

  rig.destroy();
}

function testDeformedMeshBoundsAndRaycast(manifest: RigManifest): void {
  // 1. Direct PartDeformer zero-allocation + raycast/UV parity on a strongly bent 2-bone knee.
  const kneeSpec: RigDeformSpec = {
    kind: "knee",
    root: { x: 0.5, y: 0.5 },
    axis: { x: 0, y: 1 },
    segments: { x: 4, y: 8 },
    stiffness: 0,
    weightPower: 1,
    blend: 0.14,
    band: null,
  };
  const deformer = new PartDeformer(kneeSpec, 100, 200);
  const initialBuf = deformer.livePositions;
  const drive = createDeformDrive();
  drive.bend = 70 * DEG;
  deformer.apply(drive);
  assert(deformer.livePositions === initialBuf, "PartDeformer must mutate livePositions in place without reallocating");
  assert(deformer.isDeformed, "bent knee must mark deformer as deformed");

  // Compute expected deformed foot center (tx=50, ty=190).
  const foot = deformer.mapPoint(50, 190, { x: 0, y: 0, angle: 0 });
  const fx = foot.x / 100 - 0.5;
  const fy = 0.5 - foot.y / 200;
  const bbox = deformer.geometry.boundingBox;
  assert(bbox !== null, "deformer geometry must maintain boundingBox");
  assert(
    fx >= bbox.min.x - 1e-4 && fx <= bbox.max.x + 1e-4 && fy >= bbox.min.y - 1e-4 && fy <= bbox.max.y + 1e-4,
    "deformed foot vertex must lie inside geometry boundingBox",
  );

  // Raycast at the deformed foot position hits with matching UV; raycast at the old undeformed foot misses!
  const rig = createRig(manifest, "gemini");
  for (let i = 0; i < 45; i += 1) {
    rig.update(baseFrame({ dt: 1 / 60, mood: "ready_hot", station: { seatedPose: true, workStyle: "typing" } }));
  }
  rig.root.updateMatrixWorld(true);
  const bounds = rig.billboardBounds();
  assert(bounds !== null, "billboardBounds must be valid after update");
  const leg = rig.partPose("legNear");
  assert(leg !== null && leg.deformer !== null, "gemini legNear must have a knee deformer");
  assert(leg.deformer.isDeformed, "seated legNear must deform at the knee");

  // Every deformed vertex of legNear must lie inside billboardBounds().
  const pos = leg.deformer.livePositions;
  const tw = leg.spec.width;
  const th = leg.spec.height;
  const px0 = leg.spec.pivot.x * tw;
  const py0 = leg.spec.pivot.y * th;
  const { a, b, c, d, tx, ty } = leg.posed;
  const sx = rig.rigScale;
  for (let i = 0; i < leg.deformer.vertices; i += 1) {
    const lx = (pos[i * 3]! + 0.5) * tw - px0;
    const ly = (0.5 - pos[i * 3 + 1]!) * th - py0;
    const bx = (a * lx + c * ly + tx) * sx;
    const by = -(b * lx + d * ly + ty) * sx;
    assert(
      bx >= bounds.x0 - 0.5 && bx <= bounds.x1 + 0.5 && by >= bounds.y0 - 0.5 && by <= bounds.y1 + 0.5,
      `deformed vertex (${bx.toFixed(1)}, ${by.toFixed(1)}) escaped billboardBounds`,
    );
  }

  // Raycast directly onto a deformed point of legNear's live mesh.
  const tipLocal = leg.deformer.mapPoint(tw * 0.5, th * 0.88, { x: 0, y: 0, angle: 0 });
  const tipUnit = new Vector3(tipLocal.x / tw - 0.5, 0.5 - tipLocal.y / th, 0);
  tipUnit.applyMatrix4(leg.mesh.matrixWorld);
  const raycaster = new Raycaster(new Vector3(tipUnit.x, tipUnit.y, tipUnit.z + 2), new Vector3(0, 0, -1));
  const hits = raycaster.intersectObject(leg.mesh, false);
  assert(hits.length > 0 && hits[0]?.uv !== undefined, "raycast must hit deformed legNear mesh at bent tip");
  assert(
    Math.abs(hits[0].uv.x - 0.5) < 0.08 && Math.abs(hits[0].uv.y - (1 - 0.88)) < 0.08,
    `raycast UV mismatch on deformed mesh: got (${hits[0].uv.x.toFixed(3)}, ${hits[0].uv.y.toFixed(3)})`,
  );

  deformer.dispose();
  rig.destroy();
}

function testBlinkAndExpressionStateMachine(manifest: RigManifest): void {
  // 1. Natural blink cadence (2.5-5.5s) + deterministic seed.
  const sm1 = new ExpressionStateMachine("gemini-seed");
  const sm2 = new ExpressionStateMachine("gemini-seed");
  assert(
    sm1.secondsUntilBlink >= BLINK_MIN_GAP_S && sm1.secondsUntilBlink <= BLINK_MAX_GAP_S,
    `initial blink gap ${sm1.secondsUntilBlink} out of [${BLINK_MIN_GAP_S}, ${BLINK_MAX_GAP_S}]`,
  );
  let sawBlinkPeak = false;
  for (let i = 0; i < 60 * 12; i += 1) {
    sm1.update(1 / 60, null, false);
    sm2.update(1 / 60, null, false);
    if (sm1.weights.blink > 0.95) sawBlinkPeak = true;
    assert(Math.abs(sm1.weights.blink - sm2.weights.blink) < 1e-9, "blink cadence must be deterministic for same seed");
  }
  assert(sawBlinkPeak && sm1.blinks >= 2, `expected >= 2 blinks over 12s, got ${sm1.blinks}`);

  // 2. Reduced motion freezes blink cadence (eyes open, schedule never advances).
  const smRm = new ExpressionStateMachine("rm-seed");
  const initialWait = smRm.secondsUntilBlink;
  for (let i = 0; i < 60 * 10; i += 1) smRm.update(1 / 60, "focused", true);
  assert(smRm.weights.blink === 0 && smRm.blinks === 0, "reduced motion must freeze blinks");
  assert(smRm.secondsUntilBlink === initialWait, "reduced motion must not advance blink schedule");
  assert(smRm.weights.focused === 1, "reduced motion switches target emotion cleanly without lag");

  // 3. RigAnimator drives sleep / happy / alert / focused weights & no-ops absent overlays.
  const rigNoOverlay = createRig(manifest, "gemini");
  for (let i = 0; i < 60; i += 1) rigNoOverlay.update(baseFrame({ dt: 1 / 60, mood: "idle_sleeping" }));
  assert(rigNoOverlay.probe().expression.sleep > 0.9, "idle_sleeping must drive sleep expression weight");
  assert(rigNoOverlay.probe().expression.blink === 0, "sleeping must suppress blinking");
  assert(Object.keys(rigNoOverlay.overlayOpacities()).length === 0, "absent overlays must gracefully no-op");

  rigNoOverlay.triggerCelebration();
  for (let i = 0; i < 30; i += 1) rigNoOverlay.update(baseFrame({ dt: 1 / 60, mood: "ready_hot" }));
  assert(rigNoOverlay.probe().expression.happy > 0.85, "celebrate must drive happy expression weight");
  // Let the 2.5s celebration finish before testing awaiting_approval and focused states.
  for (let i = 0; i < 160; i += 1) rigNoOverlay.update(baseFrame({ dt: 1 / 60, mood: "ready_hot" }));

  for (let i = 0; i < 45; i += 1) rigNoOverlay.update(baseFrame({ dt: 1 / 60, mood: "awaiting_approval" }));
  assert(rigNoOverlay.probe().expression.alert > 0.85, "awaiting_approval must drive alert expression weight");

  for (let i = 0; i < 45; i += 1) {
    rigNoOverlay.update(baseFrame({ dt: 1 / 60, mood: "running_turn", station: { seatedPose: true, workStyle: "typing" } }));
  }
  assert(rigNoOverlay.probe().expression.focused > 0.85, "working running_turn must drive focused expression weight");
  rigNoOverlay.destroy();

  // 4. When Phase 4 eye-patch textures ARE loaded (non-fallback), overlay opacities activate cleanly.
  const patchSrc = "characters/gemini/eyes_sleep.webp";
  const loaderWithPatch = makeStubLoader(new Set([patchSrc]));
  const rigWithOverlay = createRig(manifest, "gemini", loaderWithPatch, (spec) => ({
    ...spec,
    expressions: {
      sleep: { src: patchSrc, rect: { x: 105, y: 140, w: 139, h: 68 }, leftSrc: null, leftRect: null, offset: { x: 0, y: 0 } },
    },
  }));
  for (let i = 0; i < 60; i += 1) rigWithOverlay.update(baseFrame({ dt: 1 / 60, mood: "idle_sleeping" }));
  const opacities = rigWithOverlay.overlayOpacities();
  assert((opacities.sleep ?? 0) > 0.85, `loaded sleep overlay must activate, got ${String(opacities.sleep)}`);
  rigWithOverlay.destroy();

  // 5. Production rigs.json wires all 5 Phase 4 eye expressions + 3 arm variants for gemini/claude/gpt/grok/deepseek.
  const requiredExprs = ["blink", "sleep", "happy", "alert", "focused"] as const;
  const requiredArms = ["backArmNear", "backArmFar", "openArmNear"] as const;
  for (const id of ["gemini", "claude", "gpt", "grok", "deepseek"] as const) {
    const ch = manifest.characters[id];
    assert(ch !== undefined, `missing character "${id}" in rigs.json`);
    const loadedFiles = new Set<string>();
    for (const key of requiredExprs) {
      const expr = ch.expressions[key];
      assert(expr !== undefined, `${id}.expressions.${key} must be populated in rigs.json`);
      loadedFiles.add(expr.src);
      if (expr.leftSrc) loadedFiles.add(expr.leftSrc);
    }
    if (id === "gemini") {
      assert(ch.expressions.alert?.leftSrc !== null && ch.expressions.focused?.leftSrc !== null, "gemini heterochromia alert/focused must provide leftSrc");
    }
    for (const key of requiredArms) {
      const arm = ch.armVariants[key];
      assert(arm !== undefined, `${id}.armVariants.${key} must be populated in rigs.json`);
      loadedFiles.add(arm.file);
    }
    const rigFull = createRig(manifest, id, makeStubLoader(loadedFiles));
    for (let i = 0; i < 60; i += 1) rigFull.update(baseFrame({ dt: 1 / 60, mood: "awaiting_approval" }));
    assert((rigFull.overlayOpacities().alert ?? 0) > 0.85, `${id} alert overlay must activate on awaiting_approval`);
    const openArm = rigFull.partPose("armNear");
    assert(openArm?.spec.file === ch.armVariants.openArmNear?.file, `${id} awaiting_approval must swap to openArmNear`);
    rigFull.setView(true);
    for (let i = 0; i < 20; i += 1) rigFull.update(baseFrame({ dt: 1 / 60, mood: "ready_hot", reduceMotion: true }));
    const backNear = rigFull.partPose("armNear");
    const backFar = rigFull.partPose("armFar");
    assert(backNear?.spec.file === ch.armVariants.backArmNear?.file, `${id} back view must use backArmNear`);
    assert(backFar?.spec.file === ch.armVariants.backArmFar?.file, `${id} back view must use backArmFar`);
    rigFull.destroy();
  }
}

function testChoreographyAndLighting(manifest: RigManifest): void {
  // Squash-turn midpoint swap.
  const turn = new TurnTransition(1, false);
  turn.request(-1, true);
  turn.update(TURN_DURATION_S * 0.25, false);
  assert(turn.facing === 1 && !turn.back, "turn must not pop view before midpoint");
  assert(turn.scaleX < 0.8 && turn.scaleX >= TURN_MIN_SCALE_X, `turn scaleX should squeeze toward ${TURN_MIN_SCALE_X}`);
  const swapped = turn.update(TURN_DURATION_S * 0.3, false);
  const facingAfter = turn.facing as number;
  const backAfter = turn.back as boolean;
  assert(swapped && facingAfter === -1 && backAfter, "turn must swap facing and view at midpoint");
  turn.update(TURN_DURATION_S * 0.5, false);
  assert(!turn.active && turn.scaleX === 1, "turn should finish cleanly at scaleX = 1");

  // Seeded idle gestures + lounge visit mapping.
  const scheduler = new IdleGestureScheduler("claude-idle", manifest.characters.claude!.personality);
  let sawGesture = false;
  for (let i = 0; i < 60 * 95; i += 1) {
    scheduler.update(1 / 60, { idle: true, sleeping: false, hasTail: false, hasWings: false, reduceMotion: false });
    if (scheduler.active !== null) sawGesture = true;
  }
  assert(sawGesture && scheduler.started >= 1, "idle gesture scheduler must trigger deterministic gestures");
  assert(visitKindForAsset("prop_coffee_bar") === "sip", "coffee bar visit must map to sip");
  assert(visitKindForAsset("prop_sofa") === "lounge", "sofa visit must map to lounge");
  assert(visitKindForAsset("prop_arcade") === "play", "arcade visit must map to play");
  assert(visitKindForAsset("prop_aquarium") === "admire", "aquarium visit must map to admire");
  assert(visitKindForAsset("prop_vinyl_deck") === "play", "vinyl deck visit must map to play");
  assert(visitKindForAsset("prop_snack_bar") === "sip", "snack bar visit must map to sip");
  assert(visitKindForAsset("prop_bulletin_kiosk") === "admire", "bulletin kiosk visit must map to admire");

  // Phase 1: LightingRig theme x mood grading + dynamic neon/lantern rim lighting.
  const glowTex = makeStubTexture();
  const lighting = new LightingRig(glowTex, "cyberpunk");
  lighting.setMood("morning", true);
  lighting.setGlowPoints([
    { position: { x: 2, y: 1.2, z: 0 }, radius: 1.2, hue: "primary" },
    { position: { x: -2, y: 1.2, z: 0 }, radius: 1.2, hue: "secondary" },
  ]);
  const cyberNearCyan = lighting.sampleCharacterLight({ x: 1.6, y: 0, z: 0.2 }, createNeutralLightSample());
  const cyberNearMagenta = lighting.sampleCharacterLight({ x: -1.6, y: 0, z: 0.2 }, createNeutralLightSample());
  assert(cyberNearCyan.ambientR < 0.45 && cyberNearCyan.ambientB > cyberNearCyan.ambientR, "cyberpunk ambient must grade cool & deep");
  assert(cyberNearCyan.rimB > cyberNearCyan.rimR, "near primary cyberpunk lamp should cast cyan rim");
  assert(cyberNearMagenta.rimR > cyberNearMagenta.rimG, "near secondary cyberpunk lamp should cast magenta rim");

  lighting.setTheme("fantasy", true);
  lighting.setMood("morning", true);
  const fantasyMorning = lighting.sampleCharacterLight({ x: 1.6, y: 0, z: 0.2 }, createNeutralLightSample());
  assert(fantasyMorning.ambientR > 0.9 && fantasyMorning.ambientR > cyberNearCyan.ambientR * 2, "fantasy morning stays warm and bright");

  // Verify RigAnimator applies lighting & farLimbTint cleanly.
  const rig = createRig(manifest, "gpt");
  rig.applyLighting(cyberNearCyan);
  assert(rig.shadeUniforms.uAmbient.value.x < 0.45, "applyLighting must push uAmbient uniform");
  assert(rig.shadeUniforms.uRimColor.value.z > 0.05, "applyLighting must push uRimColor uniform");
  assert(rig.farLimbColor.r < 0.95 && rig.farLimbColor.b > rig.farLimbColor.r, "farLimbTint must tint far limbs cool");
  rig.destroy();
  lighting.destroy();
  glowTex.dispose();
}

function testRound4DragDeformParserAndDtSafety(manifest: RigManifest): void {
  // 1. P1-1: Held-character drag blend reaches 1.0 monotonically and stays strictly 1.0 with zero 30 Hz body.visible flicker.
  const dragRig = createRig(manifest, "gemini");
  let sawHidden = false;
  let prevBlend = 0;
  for (let i = 0; i < 25; i += 1) {
    dragRig.update(baseFrame({ dt: 1 / 30, dragging: true, mood: "ready_hot" }));
    const p = dragRig.probe();
    assert(p.dragBlend >= prevBlend - 1e-9, `dragBlend regressed on frame ${i}: ${prevBlend} -> ${p.dragBlend}`);
    if (sawHidden) {
      assert(p.dragBlend === 1 && !p.bodyVisible, `body.visible flickered back on frame ${i}: blend=${p.dragBlend}, visible=${String(p.bodyVisible)}`);
      assert(dragRig.pickableParts().length === 0, "fully dragged rig must not expose pickable body parts");
    }
    if (!p.bodyVisible) sawHidden = true;
    prevBlend = p.dragBlend;
  }
  assert(sawHidden && prevBlend === 1, "held drag must reach dragBlend === 1 and hide body");
  dragRig.destroy();

  // 2. P1-4(a): Swapping armNear to openArmNear resets & bypasses base elbow deformer and keeps book socket clean.
  const claudeSpec = manifest.characters.claude!;
  const openArmFile = claudeSpec.armVariants.openArmNear?.file;
  assert(openArmFile !== undefined, "claude must define openArmNear");
  const openRig = createRig(manifest, "claude", makeStubLoader(new Set([openArmFile])));
  // First bend the elbow strongly while reading at a station.
  for (let i = 0; i < 40; i += 1) {
    openRig.update(baseFrame({ dt: 1 / 60, mood: "running_turn", station: { seatedPose: true, workStyle: "reading" } }));
  }
  const readingArm = openRig.partPose("armNear");
  assert(readingArm !== null && readingArm.deformer !== null && readingArm.deformer.isDeformed, "base armNear should deform at elbow while reading");
  // Now raise hand via awaiting_approval -> swaps to openArmNear and bypasses elbow deformer!
  for (let i = 0; i < 50; i += 1) {
    openRig.update(baseFrame({ dt: 1 / 60, mood: "awaiting_approval" }));
  }
  const raisedArm = openRig.partPose("armNear");
  const raisedBook = openRig.partPose("book");
  assert(raisedArm !== null && raisedBook !== null, "claude armNear and book must exist in front view");
  assert(raisedArm.spec.file === openArmFile, "awaiting_approval must swap to openArmNear");
  assert(raisedArm.deformer === null, "openArmNear must bypass base armNear elbow deformer");
  const posAttr = raisedArm.mesh.geometry.getAttribute("position");
  for (let i = 0; i < posAttr.count; i += 1) {
    const x = posAttr.getX(i);
    const y = posAttr.getY(i);
    assert(x >= -0.5001 && x <= 0.5001 && y >= -0.5001 && y <= 0.5001, `openArmNear vertex (${x}, ${y}) escaped undeformed unit quad`);
  }
  // Verify book rides cleanly on undeformed openArmNear socket!
  const sock = raisedBook.spec.socket!;
  const lx = (sock.x - raisedArm.spec.pivot.x) * raisedArm.spec.width;
  const ly = (sock.y - raisedArm.spec.pivot.y) * raisedArm.spec.height;
  const handX = raisedArm.posed.a * lx + raisedArm.posed.c * ly + raisedArm.posed.tx;
  const handY = raisedArm.posed.b * lx + raisedArm.posed.d * ly + raisedArm.posed.ty;
  const bookDist = Math.hypot(raisedBook.posed.tx - handX, raisedBook.posed.ty - handY);
  const expectedOffset = Math.hypot(raisedBook.spec.offset.x, raisedBook.spec.offset.y);
  assert(Math.abs(bookDist - expectedOffset) < 0.75, `book detached from undeformed openArmNear socket: err=${Math.abs(bookDist - expectedOffset).toFixed(3)}`);
  openRig.destroy();

  // 3. P2-1: attachToSocket never divides by parent scale even with tiny subnormal scales.
  const tinyScaleRig = createRig(manifest, "claude", makeStubLoader(new Set([openArmFile])), (spec) => ({
    ...spec,
    armVariants: {
      ...spec.armVariants,
      openArmNear: { ...spec.armVariants.openArmNear!, scale: 5e-324 },
    },
  }));
  for (let i = 0; i < 40; i += 1) tinyScaleRig.update(baseFrame({ dt: 1 / 60, mood: "awaiting_approval" }));
  const tinyBook = tinyScaleRig.partPose("book");
  assert(
    tinyBook !== null &&
      Number.isFinite(tinyBook.posed.a) &&
      Number.isFinite(tinyBook.posed.d) &&
      Number.isFinite(tinyBook.posed.tx) &&
      Number.isFinite(tinyBook.posed.ty),
    "attachToSocket must never overflow to NaN even if parent scale is subnormal",
  );
  tinyScaleRig.destroy();

  // 4. P1-4(c) & P1-2: Non-finite, huge dt, or extreme finite screenVx (Number.MAX_VALUE at 60 Hz) never poisons springs or head.posed.
  const dtRig = createRig(manifest, "gpt");
  for (const badFrame of [
    baseFrame({ dt: Number.NaN, screenVx: Number.POSITIVE_INFINITY, screenSpeed: Number.NaN }),
    baseFrame({ dt: Number.POSITIVE_INFINITY, moving: true, screenVx: -Number.POSITIVE_INFINITY }),
    baseFrame({ dt: -5, moving: true }),
    baseFrame({ dt: 1e9, moving: true, screenVx: 500, screenSpeed: 500 }),
    baseFrame({ dt: 1 / 60, moving: true, screenVx: Number.MAX_VALUE, screenSpeed: Number.MAX_VALUE }),
    baseFrame({ dt: 1 / 60, moving: true, screenVx: -Number.MAX_VALUE, screenSpeed: 0 }),
  ]) {
    dtRig.update(badFrame);
    const p = dtRig.probe();
    const head = dtRig.partPose("head");
    assert(
      Number.isFinite(p.wingAngle) &&
        Number.isFinite(p.tailAngle) &&
        Number.isFinite(p.leanAngle) &&
        Number.isFinite(p.breath) &&
        Number.isFinite(p.dragBlend) &&
        Number.isFinite(p.swayAmp),
      `non-finite probe output after bad frame dt=${String(badFrame.dt)} vx=${String(badFrame.screenVx)}`,
    );
    assert(
      head !== null &&
        Number.isFinite(head.posed.a) &&
        Number.isFinite(head.posed.b) &&
        Number.isFinite(head.posed.c) &&
        Number.isFinite(head.posed.d) &&
        Number.isFinite(head.posed.tx) &&
        Number.isFinite(head.posed.ty),
      `non-finite head.posed after bad dt=${String(badFrame.dt)}`,
    );
  }
  dtRig.destroy();
}

function testEyeOverlayRimIsolation(manifest: RigManifest): void {
  assert(EYE_OVERLAY_RIM_SCALE === 0, "eye-patch overlays must carry zero rim light");
  // A strong Cyberpunk lantern-evening neon rim right next to the character (worst case for halos).
  const glowTex = makeStubTexture();
  const lighting = new LightingRig(glowTex, "cyberpunk");
  lighting.setMood("lantern-evening", true);
  lighting.setGlowPoints([{ position: { x: 1.2, y: 1.2, z: 0 }, radius: 1.2, hue: "primary" }]);
  const neon = lighting.sampleCharacterLight({ x: 0.9, y: 0, z: 0.2 }, createNeutralLightSample());
  assert(neon.rimR + neon.rimG + neon.rimB > 0.5, "test light must cast a strong neon rim");

  for (const id of ["gemini", "claude", "gpt", "grok", "deepseek"] as const) {
    const spec = manifest.characters[id];
    assert(spec !== undefined, `missing ${id}`);
    const rig = createRig(manifest, id, makeStubLoader(phase4Files(spec)));
    rig.applyLighting(neon);
    for (let i = 0; i < 30; i += 1) rig.update(baseFrame({ mood: "awaiting_approval" }));

    const head = rig.partShading("head");
    assert(head !== null, `${id} head materials missing`);
    assert(head.rimScale.value === 1 && head.shade === rig.shadeUniforms, `${id} head keeps full rim light on the rig grade`);
    for (const name of ["torso", "armNear", "armFar", "legNear", "legFar", "backHair"]) {
      const part = rig.partShading(name);
      if (part) assert(part.rimScale.value === 1, `${id}.${name} silhouette part must keep rimScale 1`);
    }
    const headShader = compileShaderStub(head.cutout);
    assert(headShader.uniforms.uRimScale === head.rimScale, `${id} head shader must bind its own uRimScale`);
    assert(headShader.fragmentShader.includes("uRimScale * open"), "rim term must be scaled by uRimScale in the fragment shader");
    assert(headShader.fragmentShader.includes("uRimScale > 0.001"), "zero-rim materials must skip the rim taps entirely");

    const overlays = rig.overlayShading();
    assert(overlays.length === 5, `${id} must load all 5 eye patches, got ${overlays.length}`);
    for (const { key, materials } of overlays) {
      assert(materials.rimScale.value === 0, `${id}.${key} eye patch must have rimScale 0 (no glowing patch border)`);
      assert(materials.shade === head.shade, `${id}.${key} eye patch must share the head's grade uniforms by reference`);
      for (const pass of [materials.cutout, materials.edge]) {
        const shader = compileShaderStub(pass);
        for (const name of ["uAmbient", "uSaturation", "uShadowTint", "uShadowStrength", "uRimColor", "uRimDir", "uRimWidth"]) {
          assert(shader.uniforms[name] === headShader.uniforms[name], `${id}.${key} ${name} must be the head's exact uniform object`);
        }
        assert(shader.uniforms.uRimScale === materials.rimScale, `${id}.${key} shader must bind the zero rim scale`);
      }
    }
    // The shared grade really carries the theme x mood sample (ambient / saturation / shadow tint).
    const u = rig.shadeUniforms;
    assert(
      Math.abs(u.uAmbient.value.x - neon.ambientR) < 1e-9 &&
        Math.abs(u.uAmbient.value.z - neon.ambientB) < 1e-9 &&
        u.uSaturation.value === neon.saturation &&
        Math.abs(u.uShadowTint.value.y - neon.shadowG) < 1e-9 &&
        u.uShadowStrength.value === neon.shadowStrength,
      `${id} overlays and head must grade with the sampled ambient / saturation / shadow tint`,
    );
    rig.destroy();
  }
  lighting.destroy();
  glowTex.dispose();
}

function testClaudeBookOpenPalmHandOff(manifest: RigManifest): void {
  assert(OPEN_PALM_PROP_FADE_START < OPEN_PALM_SWAP, "book must finish fading before the palm opens");
  const spec = manifest.characters.claude;
  assert(spec !== undefined, "missing claude");
  const openFile = spec.armVariants.openArmNear?.file;
  const bookFile = spec.front.parts.book?.file;
  assert(openFile !== undefined && bookFile !== undefined, "claude needs openArmNear + book");
  const rig = createRig(manifest, "claude", makeStubLoader(new Set([openFile])), undefined, { idleGestures: false });
  const bookPickable = (): boolean => rig.pickableParts().some((p) => p.file === bookFile);

  for (let i = 0; i < 40; i += 1) rig.update(baseFrame({ mood: "ready_hot" }));
  let book = rig.partPose("book");
  assert(book !== null && book.mesh.visible && book.opacity === 1 && bookPickable(), "book held and pickable at rest");

  let sawOpen = false;
  let sawPartial = false;
  const check = (label: string): void => {
    const arm = rig.partPose("armNear");
    const b = rig.partPose("book");
    assert(arm !== null && b !== null, "claude armNear + book must exist");
    assert(Number.isFinite(b.posed.tx) && Number.isFinite(b.posed.ty), `${label}: book transform must stay finite`);
    if (arm.spec.file === openFile) {
      sawOpen = true;
      assert(!b.mesh.visible && b.opacity === 0, `${label}: book must never show while the open palm waves (opacity ${b.opacity})`);
      assert(!bookPickable(), `${label}: hidden book must not be pickable`);
    } else if (b.opacity > 0.011 && b.opacity < 0.999) {
      sawPartial = true;
      assert(b.mesh.visible, `${label}: fading book stays drawn (translucent) until it is gone`);
    }
  };
  for (let i = 0; i < 90; i += 1) {
    rig.update(baseFrame({ mood: "awaiting_approval" }));
    check(`approval f${i}`);
  }
  assert(sawOpen, "awaiting_approval must open the near palm");
  assert(sawPartial, "book must fade out smoothly before the swap (no single-frame pop)");

  // Hand lowers again: the fist returns and takes the book back at full opacity (depth cutout restored).
  for (let i = 0; i < 150; i += 1) rig.update(baseFrame({ mood: "ready_hot" }));
  book = rig.partPose("book");
  const arm = rig.partPose("armNear");
  assert(arm !== null && arm.spec.file !== openFile, "near arm returns to the fist after the wave");
  assert(book !== null && book.mesh.visible && book.opacity === 1 && book.mesh.material.visible, "book returns to the hand fully opaque");
  assert(bookPickable(), "returned book is pickable again");

  // Celebration (and stretch) use the same hand-off.
  sawOpen = false;
  rig.triggerCelebration();
  for (let i = 0; i < 70; i += 1) {
    rig.update(baseFrame({ mood: "ready_hot" }));
    check(`celebrate f${i}`);
  }
  assert(sawOpen, "celebration must open the near palm");
  rig.destroy();

  // Without open-palm art the fist never opens, so it keeps holding the book.
  const fallbackRig = createRig(manifest, "claude", makeStubLoader(), undefined, { idleGestures: false });
  for (let i = 0; i < 90; i += 1) {
    fallbackRig.update(baseFrame({ mood: "awaiting_approval" }));
    const b = fallbackRig.partPose("book");
    assert(b !== null && b.mesh.visible && b.opacity === 1, "fist without open-palm art keeps the book");
  }
  fallbackRig.destroy();
}

/** Hand centroids (normalized texture px, measured from the art) of every arm image the rig can show. */
const VARIANT_KEYS = ["openArmNear", "backArmNear", "backArmFar", "raisedArmNear", "raisedArmFar", "raisedBackArmNear", "raisedBackArmFar", "mouthArm", "sipArm", "holdArm"] as const;
type HandArt = "armNear" | "armFar" | (typeof VARIANT_KEYS)[number];
const HAND_CENTROID: Readonly<Record<string, Readonly<Record<HandArt, readonly [number, number]>>>> = {
  gemini: {
    armNear: [0.720, 0.791],
    armFar: [0.723, 0.792],
    openArmNear: [0.696, 0.765],
    backArmNear: [0.766, 0.780],
    backArmFar: [0.752, 0.785],
    raisedArmNear: [0.427, 0.130],
    raisedArmFar: [0.759, 0.126],
    raisedBackArmNear: [0.751, 0.135],
    raisedBackArmFar: [0.277, 0.135],
    mouthArm: [0.781, 0.232],
    sipArm: [0.64, 0.18],
    holdArm: [0.6, 0.78],
  },
  claude: {
    armNear: [0.759, 0.714],
    armFar: [0.757, 0.701],
    openArmNear: [0.748, 0.709],
    backArmNear: [0.772, 0.750],
    backArmFar: [0.771, 0.757],
    raisedArmNear: [0.329, 0.211],
    raisedArmFar: [0.687, 0.210],
    raisedBackArmNear: [0.692, 0.202],
    raisedBackArmFar: [0.304, 0.203],
    mouthArm: [0.825, 0.219],
    sipArm: [0.719, 0.231],
    holdArm: [0.6, 0.72],
  },
  gpt: {
    armNear: [0.780, 0.816],
    armFar: [0.767, 0.813],
    openArmNear: [0.747, 0.774],
    backArmNear: [0.777, 0.830],
    backArmFar: [0.786, 0.835],
    raisedArmNear: [0.263, 0.204],
    raisedArmFar: [0.732, 0.204],
    raisedBackArmNear: [0.726, 0.200],
    raisedBackArmFar: [0.257, 0.200],
    mouthArm: [0.839, 0.245],
    sipArm: [0.56, 0.21],
    holdArm: [0.5, 0.76],
  },
  grok: {
    armNear: [0.726, 0.682],
    armFar: [0.705, 0.661],
    openArmNear: [0.712, 0.677],
    backArmNear: [0.700, 0.704],
    backArmFar: [0.692, 0.709],
    raisedArmNear: [0.337, 0.238],
    raisedArmFar: [0.673, 0.245],
    raisedBackArmNear: [0.677, 0.229],
    raisedBackArmFar: [0.312, 0.224],
    mouthArm: [0.755, 0.256],
    sipArm: [0.719, 0.231],
    holdArm: [0.6, 0.72],
  },
  deepseek: {
    armNear: [0.738, 0.690],
    armFar: [0.732, 0.681],
    openArmNear: [0.735, 0.691],
    backArmNear: [0.733, 0.737],
    backArmFar: [0.726, 0.738],
    raisedArmNear: [0.333, 0.235],
    raisedArmFar: [0.678, 0.236],
    raisedBackArmNear: [0.678, 0.233],
    raisedBackArmFar: [0.317, 0.233],
    mouthArm: [0.770, 0.249],
    sipArm: [0.718, 0.226],
    holdArm: [0.6, 0.721],
  },
};

interface HandProbe {
  /** Hand position ahead of the shoulder (rig px, positive = the way the character faces). */
  forward: number;
  /** Hand position above the shoulder (rig px). */
  above: number;
  x: number;
  y: number;
  file: string;
  z: number;
  variant: (typeof VARIANT_KEYS)[number] | null;
}

function probeHand(rig: RigAnimator, id: string, spec: RigCharacterSpec, name: "armNear" | "armFar"): HandProbe {
  const arm = rig.partPose(name);
  const art = HAND_CENTROID[id];
  assert(arm !== null && art !== undefined, `${id} ${name} must exist`);
  const variant = VARIANT_KEYS.find((k) => spec.armVariants[k]?.file === arm.spec.file) ?? null;
  const [u, v] = art[variant ?? name];
  const p = applyPosed(arm.posed, (u - arm.spec.pivot.x) * arm.spec.width, (v - arm.spec.pivot.y) * arm.spec.height);
  return { forward: p.x - arm.posed.tx, above: arm.posed.ty - p.y, x: p.x, y: p.y, file: arm.spec.file, z: arm.mesh.matrix.elements[14]!, variant };
}

/** The hand is further out than its shoulder, on the shoulder's own side of the body. */
function besideBody(hand: HandProbe, torsoX: number): boolean {
  return Math.sign(hand.forward) === Math.sign(hand.x - hand.forward - torsoX);
}

function testHandsStayInFront(manifest: RigManifest): void {
  assert(RAISE_NEAR_DEG < 0 && RAISE_REACH_DEG < 0, "lifted hands must travel forward (negative angles)");
  assert(RAISE_NEAR_DEG + RAISE_REACH_DEG > -75, "the default reach must stop before the hand slips behind the head");
  const styles = ["typing", "reading", "sketching", "writing"] as const;
  const visits = ["sip", "lounge", "play", "admire"] as const;
  const seen = new Set<string>();
  for (const id of ["gemini", "claude", "gpt", "grok", "deepseek"] as const) {
    const spec = manifest.characters[id];
    assert(spec !== undefined, `missing ${id}`);
    const cases: { label: string; frame: Partial<RigFrameInput>; cheer?: boolean; mini?: boolean; emote?: RigEmote }[] = [
      { label: "idle", frame: {} },
      { label: "approval", frame: { mood: "awaiting_approval" } },
      { label: "seated approval", frame: { mood: "awaiting_approval", station: { seatedPose: true, workStyle: "typing" } } },
      { label: "sleep", frame: { mood: "idle_sleeping" } },
      { label: "seated idle", frame: { station: { seatedPose: true, workStyle: "typing" } } },
      { label: "cheer", frame: {}, cheer: true },
      { label: "mini idle", frame: {}, mini: true },
      { label: "mini work", frame: { mood: "running_turn" }, mini: true },
      { label: "mini approval", frame: { mood: "awaiting_approval" }, mini: true },
      { label: "mini cheer", frame: {}, cheer: true, mini: true },
    ];
    for (const workStyle of styles) {
      for (const seatedPose of [true, false]) cases.push({ label: `${workStyle} ${seatedPose ? "seated" : "standing"}`, frame: { mood: "running_turn", station: { seatedPose, workStyle } } });
    }
    for (const visit of visits) cases.push({ label: `visit ${visit}`, frame: { visit } });
    for (const emote of RIG_EMOTES) {
      cases.push({ label: `emote ${emote}`, frame: {}, emote });
      cases.push({ label: `emote ${emote} at the desk`, frame: { mood: "running_turn", station: { seatedPose: true, workStyle: "typing" } }, emote });
    }
    for (const back of [false, true]) {
      for (const c of cases) {
        const rig = createRig(manifest, id, makeStubLoader(phase4Files(spec)), undefined, { idleGestures: false, compactArms: c.mini ?? false });
        rig.setView(back);
        rig.update(baseFrame({ reduceMotion: true }));
        if (c.cheer) rig.triggerCelebration();
        for (let i = 0; i < 300; i += 1) {
          if (c.emote && i === 40) {
            rig.playEmote(c.emote);
            rig.talkFor(3);
          }
          rig.update(baseFrame({ dt: 1 / 30, ...c.frame }));
          const head = rig.partPose("head");
          const torso = rig.partPose("torso");
          const eyes = spec.expressions.alert?.rect;
          assert(head !== null && torso !== null && eyes !== undefined, `${id} ${c.label}: head, torso and eyes exist`);
          // Standing approvals deliberately turn to face the viewer, so follow the live view.
          const showsBack = rig.probe().back;
          for (const name of ["armNear", "armFar"] as const) {
            const tag = `${id} ${back ? "back" : "front"} ${c.label} ${name} f${i}`;
            const hand = probeHand(rig, id, spec, name);
            const overhead = hand.variant !== null && hand.variant.startsWith("raised");
            // Behind the shoulder is only fine up in the air beside the head, on the way there from outside,
            // and for the far arm seen from behind, which hangs at its own side of the body.
            const beside = besideBody(hand, torso.posed.tx);
            const sweeping = hand.variant === "raisedArmNear" && spec.armVariants.raisedArmNear?.frontFrom !== null && beside;
            const hangsBehind = showsBack && name === "armFar" && beside && hand.above < 0;
            assert(hand.forward > -4 || (overhead && hand.above > 10) || sweeping || hangsBehind, `${tag}: hand went behind its shoulder (${hand.forward.toFixed(1)}, ${hand.above.toFixed(1)} up)`);
            if (showsBack) {
              const covered = name === "armFar" ? torso : head;
              assert(hand.z < covered.mesh.matrix.elements[14]!, `${tag}: draws behind the ${name === "armFar" ? "torso" : "hair"}`);
              if (name === "armNear") assert(hand.z > torso.mesh.matrix.elements[14]!, `${tag}: the near arm draws over the torso`);
              const backArt = name === "armNear" ? (["backArmNear", "raisedBackArmNear"] as const) : (["backArmFar", "raisedBackArmFar"] as const);
              assert(backArt.some((key) => spec.armVariants[key]?.file === hand.file), `${tag}: back views keep the back arm art`);
            } else if (overhead) {
              assert(hand.z < head.mesh.matrix.elements[14]!, `${tag}: an overhead arm never covers the face`);
            } else {
              const eyeBottom = applyPosed(head.posed, eyes.x + eyes.w / 2 - head.spec.pivot.x * head.spec.width, eyes.y + eyes.h - head.spec.pivot.y * head.spec.height);
              assert(hand.y > eyeBottom.y, `${tag}: hand must stay below the eyes (${hand.y.toFixed(1)} vs ${eyeBottom.y.toFixed(1)})`);
            }
          }
        }
        rig.destroy();
      }
    }
    // Idle gestures play out on their own schedule: hands stay in front through every one of them.
    const idleRig = createRig(manifest, id, makeStubLoader(phase4Files(spec)), (s) => ({
      ...s,
      personality: { ...s.personality, gestureEveryS: 8 },
    }));
    const charSeen = new Set<string>();
    for (let i = 0; i < 4500 && !(charSeen.has("stretch") && charSeen.has("yawn")); i += 1) {
      idleRig.update(baseFrame({ dt: 1 / 15 }));
      const gesture = idleRig.probe().gesture;
      if (gesture === null) continue;
      seen.add(gesture);
      charSeen.add(gesture);
      const torso = idleRig.partPose("torso");
      assert(torso !== null, `${id}: torso exists`);
      for (const name of ["armNear", "armFar"] as const) {
        const hand = probeHand(idleRig, id, spec, name);
        const overhead = hand.variant !== null && hand.variant.startsWith("raised");
        const sweeping = hand.variant === "raisedArmNear" && spec.armVariants.raisedArmNear?.frontFrom !== null && besideBody(hand, torso.posed.tx);
        assert(hand.forward > -4 || (overhead && hand.above > 10) || sweeping, `${id} gesture ${gesture} ${name}: hand went behind its shoulder (${hand.forward.toFixed(1)})`);
      }
    }
    idleRig.destroy();
  }
  assert(seen.has("stretch") && seen.has("yawn"), `idle runs must cover stretch and yawn (saw ${[...seen].join(", ")})`);
}

/** Requested emotes play once, show on her face, and stop when she is picked up. */
function testRequestedEmotes(manifest: RigManifest): void {
  for (const id of ["gemini", "claude", "gpt", "grok", "deepseek"] as const) {
    const spec = manifest.characters[id];
    assert(spec !== undefined, `missing ${id}`);
    const rig = createRig(manifest, id, makeStubLoader(phase4Files(spec)), undefined, { idleGestures: false });
    const run = (seconds: number, frame: Partial<RigFrameInput> = {}): void => {
      for (let t = 0; t < seconds; t += 1 / 30) rig.update(baseFrame({ dt: 1 / 30, ...frame }));
    };
    run(1);
    const rest = probeHand(rig, id, spec, "armNear").y;
    rig.playEmote("wave");
    run(0.9);
    assert(rig.probe().emote === "wave" && rig.probe().expressionTarget === "happy", `${id}: a wave smiles`);
    assert(probeHand(rig, id, spec, "armNear").y < rest - 8, `${id}: a wave lifts the near hand (screen-up is negative)`);
    run(2.5);
    assert(rig.probe().emote === null && Math.abs(probeHand(rig, id, spec, "armNear").y - rest) < 6, `${id}: the hand comes back down`);
    rig.playEmote("focused");
    run(0.2);
    assert(rig.probe().expressionTarget === "focused", `${id}: focused face`);
    rig.playEmote("think");
    run(0.2, { dragging: true });
    assert(rig.probe().emote === null, `${id}: picking her up ends an emote`);
    rig.playEmote("nod");
    run(0.1, { mood: "idle_sleeping" });
    assert(rig.probe().emote === null, `${id}: asleep means no emotes`);
    rig.destroy();
  }
}

/** Overhead arms, the hand at the mouth and the held cup (art package ART1). */
function testOverheadMouthAndCup(manifest: RigManifest): void {
  for (const id of ["gemini", "claude", "gpt", "grok", "deepseek"] as const) {
    const spec = manifest.characters[id];
    assert(spec !== undefined, `missing ${id}`);
    const make = (): RigAnimator => createRig(manifest, id, makeStubLoader(phase4Files(spec)), undefined, { idleGestures: false });
    const eyes = spec.expressions.alert!.rect;
    const faceBox = (rig: RigAnimator): { left: number; right: number; eyeLine: number } => {
      const head = rig.partPose("head")!;
      const at = (x: number, y: number): { x: number; y: number } => applyPosed(head.posed, x - head.spec.pivot.x * head.spec.width, y - head.spec.pivot.y * head.spec.height);
      return { left: at(eyes.x, eyes.y).x, right: at(eyes.x + eyes.w, eyes.y).x, eyeLine: at(eyes.x + eyes.w / 2, eyes.y + eyes.h / 2).y };
    };

    // Cheer: both arms up in a V, hands at or above the shoulders and outside the face, then back to rest art.
    for (const back of [false, true]) {
      const rig = make();
      rig.setView(back);
      for (let i = 0; i < 40; i += 1) rig.update(baseFrame({ station: { seatedPose: true, workStyle: "typing" } }));
      const low = { near: probeHand(rig, id, spec, "armNear").above, far: probeHand(rig, id, spec, "armFar").above };
      rig.triggerCelebration();
      let checked = 0;
      for (let i = 0; i < 50; i += 1) {
        rig.update(baseFrame({ station: { seatedPose: true, workStyle: "typing" } }));
        if (i < 30) continue;
        const showsBack = rig.probe().back;
        const near = probeHand(rig, id, spec, "armNear");
        const far = probeHand(rig, id, spec, "armFar");
        assert(near.variant === (showsBack ? "raisedBackArmNear" : "raisedArmNear") && far.variant === (showsBack ? "raisedBackArmFar" : "raisedArmFar"), `${id}: cheer uses the overhead art (${String(near.variant)}, ${String(far.variant)})`);
        assert(near.above > -3 && far.above > -3 && near.above - low.near > 20 && far.above - low.far > 20, `${id}: cheering hands are up (${near.above.toFixed(1)}, ${far.above.toFixed(1)})`);
        assert(Math.sign(near.forward) === -Math.sign(far.forward), `${id}: the arms open to both sides`);
        if (!showsBack) {
          const face = faceBox(rig);
          assert(near.x < face.left && far.x > face.right, `${id}: overhead hands stay off the face`);
        }
        checked += 1;
      }
      assert(checked === 20, `${id}: cheer checked`);
      for (let i = 0; i < 240; i += 1) rig.update(baseFrame({ station: { seatedPose: true, workStyle: "typing" } }));
      assert(!String(probeHand(rig, id, spec, "armNear").variant).startsWith("raised"), `${id}: the arms come back down`);
      rig.destroy();
    }

    // Approval raises one hand beside the head, with the far hand at rest.
    const tinted = (s: RigCharacterSpec): RigCharacterSpec => ({ ...s, front: { ...s.front, parts: { ...s.front.parts, armFar: { ...s.front.parts.armFar!, farTint: true } } } });
    const ask = createRig(manifest, id, makeStubLoader(phase4Files(spec)), tinted, { idleGestures: false });
    for (let i = 0; i < 90; i += 1) ask.update(baseFrame({ mood: "awaiting_approval" }));
    assert(probeHand(ask, id, spec, "armNear").variant === "raisedArmNear" && probeHand(ask, id, spec, "armFar").variant === null, `${id}: approval raises the near hand only`);
    const farRest = ask.partPose("armFar")!;
    assert(farRest.mesh.material.color.r < 1, `${id}: the resting far arm keeps its shade`);
    ask.triggerCelebration();
    for (let i = 0; i < 40; i += 1) ask.update(baseFrame());
    assert(ask.partPose("armFar")!.mesh.material.color.r === 1, `${id}: an overhead far arm is fully lit`);
    for (let i = 0; i < 240; i += 1) ask.update(baseFrame());
    assert(ask.partPose("armFar")!.mesh.material.color.r < 1, `${id}: and shaded again at rest`);
    ask.destroy();
    const drawnShade = make();
    for (let i = 0; i < 60; i += 1) drawnShade.update(baseFrame());
    assert(spec.front.parts.armFar!.farTint || drawnShade.partPose("armFar")!.mesh.material.color.r === 1, `${id}: an arm whose shade is drawn is not shaded again`);
    drawnShade.destroy();

    // Sipping. The drawn rest arm holds the cup at the waist, behind the face; the sip arm holds it at the lips, in
    // front of the face and below the eyes.
    const sipFile = spec.armVariants.sipArm?.file;
    const holdFile = spec.armVariants.holdArm?.file;
    assert(sipFile !== undefined && holdFile !== undefined, `${id}: the pack ships the arms that hold the cup`);
    const sip = createRig(manifest, id, makeStubLoader(phase4Files(spec)), undefined, { idleGestures: false });
    let atMouth = 0;
    let lowered = 0;
    for (let i = 0; i < 420; i += 1) {
      sip.update(baseFrame({ visit: "sip" }));
      if (i < 60) continue;
      const held = sip.heldProbe();
      const hand = probeHand(sip, id, spec, "armNear");
      const eyeLine = faceBox(sip).eyeLine;
      const headZ = sip.partPose("head")!.mesh.matrix.elements[14]!;
      if (hand.variant === "sipArm") {
        atMouth += 1;
        assert(held.forearmInFront, `${id}: the hand at the mouth holds its own cup, in front of the face`);
        assert(hand.y > eyeLine + 4, `${id}: the sipping hand stays below the eyes (${(hand.y - eyeLine).toFixed(1)})`);
        continue;
      }
      assert(hand.variant === "holdArm", `${id}: drinking shows only drawn cup arms (${String(hand.variant)})`);
      lowered += 1;
      assert(!held.forearmInFront && hand.z < headZ, `${id}: the cup drawn in the lowered hand stays behind the face`);
    }
    assert(atMouth > 30 && lowered > 200, `${id}: she sips and rests (${atMouth}, ${lowered})`);
    for (let i = 0; i < 90; i += 1) sip.update(baseFrame());
    assert(!sip.heldProbe().forearmInFront, `${id}: the cup goes away after the visit`);
    sip.setView(true);
    for (let i = 0; i < 90; i += 1) sip.update(baseFrame({ visit: "sip" }));
    assert(!sip.probe().back || !sip.heldProbe().forearmInFront, `${id}: no floating cup from behind`);
    sip.destroy();

    // Without the art, the older poses still work.
    const plain = createRig(manifest, id, makeStubLoader(openPalmFiles(spec)), undefined, { idleGestures: false });
    for (let i = 0; i < 90; i += 1) plain.update(baseFrame({ mood: "awaiting_approval" }));
    assert(probeHand(plain, id, spec, "armNear").variant === "openArmNear", `${id}: falls back to the open palm`);
    plain.destroy();
  }
}

/** Short chibi arms: only the hand of a raised arm passes over the hair, and a hanging far arm stays put. */
function testSplitRaisedArm(manifest: RigManifest): void {
  const baseSpec = manifest.characters.gemini!;
  const spec: RigCharacterSpec = {
    ...baseSpec,
    armVariants: {
      ...baseSpec.armVariants,
      raisedArmNear: { ...baseSpec.armVariants.raisedArmNear!, frontFrom: 0.4, inFront: true, raiseDeg: -50 },
    },
    front: {
      ...baseSpec.front,
      parts: {
        ...baseSpec.front.parts,
        armFar: { ...baseSpec.front.parts.armFar!, restDeg: -6, restBendDeg: 30 },
      },
    },
  };
  const make = (): RigAnimator => createRig(manifest, "gemini", makeStubLoader(phase4Files(spec)), () => spec, { idleGestures: false });

  const rig = make();
  for (let i = 0; i < 40; i += 1) rig.update(baseFrame());
  assert(!rig.heldProbe().forearmInFront, "a hanging arm has nothing in front of the head");
  rig.triggerCelebration();
  let raised = 0;
  for (let i = 0; i < 60; i += 1) {
    rig.update(baseFrame());
    const near = probeHand(rig, "gemini", spec, "armNear");
    const up = near.variant === "raisedArmNear";
    assert(rig.heldProbe().forearmInFront === up, "the hand draws over the head exactly while the arm is raised");
    if (!up) continue;
    raised += 1;
    const head = rig.partPose("head")!;
    assert(near.z < head.mesh.matrix.elements[14]!, "the shoulder stays under the hair");
    assert(near.forward < 0, `the arm sweeps up from outside, never across the face (${near.forward.toFixed(1)})`);
  }
  assert(raised > 30, `the arm is raised (${raised} frames)`);
  rig.destroy();

  const rest = make();
  for (let i = 0; i < 60; i += 1) rest.update(baseFrame());
  const hanging = probeHand(rest, "gemini", spec, "armFar");
  let sips = 0;
  for (let i = 0; i < 420; i += 1) {
    rest.update(baseFrame({ visit: "sip" }));
    if (i < 60) continue;
    const lifted = probeHand(rest, "gemini", spec, "armNear").variant;
    sips += lifted === "sipArm" ? 1 : 0;
    const far = probeHand(rest, "gemini", spec, "armFar");
    assert(Math.abs(far.forward - hanging.forward) < 8 && Math.abs(far.above - hanging.above) < 8, "the far hand hangs while the near hand lifts the cup");
  }
  assert(sips > 30, `she sips (${sips} frames)`);
  rest.destroy();
}

/**
 * Drinking shows the arms drawn with the cup in the hand (at rest, halfway, at the lips), the hand gliding from one
 * drawing to the next; a yawn keeps the empty hand at the mouth.
 */
function testSipArmHoldsTheCup(manifest: RigManifest): void {
  for (const id of ["gemini", "claude", "gpt", "grok", "deepseek"] as const) {
    const spec = manifest.characters[id];
    assert(spec !== undefined, `missing ${id}`);
    testSipArmOf(manifest, id, spec);
  }
}

function testSipArmOf(manifest: RigManifest, id: string, spec: RigCharacterSpec): void {
  const { sipArm, mouthArm, holdArm } = spec.armVariants;
  assert(sipArm !== undefined && mouthArm !== undefined && holdArm !== undefined, `${id}: the pack ships the cup arms and the mouth arm`);
  assert(sipArm.hand !== null && holdArm.hand !== null, `${id}: each cup arm marks its hand`);
  const cupFiles = [holdArm.file, sipArm.file];
  /** An equal-power crossfade: the two opacities' squares add up to one. */
  const equalPower = (a: number, b: number): boolean => Math.abs(a * a + b * b - 1) < 0.01;

  for (const how of ["visit", "emote"] as const) {
    const rig = createRig(manifest, id, makeStubLoader(phase4Files(spec)), undefined, { idleGestures: false });
    for (let i = 0; i < 60; i += 1) rig.update(baseFrame());
    if (how === "emote") rig.playEmote("coffee");
    let sipping = 0;
    let lowered = 0;
    let swaps = 0;
    let fading = 0;
    let taking = 0;
    // The drawing on screen (index in `cupFiles`) and its hand a frame ago.
    let shown = -1;
    let prevHand: { x: number; y: number } | null = null;
    for (let i = 0; i < 360; i += 1) {
      rig.update(baseFrame({ visit: how === "visit" ? "sip" : null }));
      const arm = rig.partPose("armNear")!;
      const held = rig.heldProbe();
      const fadeIn = held.crossfading;
      assert(arm.spec.file !== mouthArm.file, `${id} ${how}: drinking never shows the empty hand at the mouth`);
      const at = cupFiles.indexOf(arm.spec.file);
      if (at < 0) {
        // Taking the cup: the rest drawing crossfades in over the plain arm.
        if (fadeIn) {
          taking += 1;
          assert(fadeIn.file === holdArm.file, `${id} ${how}: she takes the cup in the rest drawing (${fadeIn.file})`);
          assert(equalPower(arm.opacity, fadeIn.opacity), `${id} ${how}: the plain arm and the rest drawing crossfade (${arm.opacity.toFixed(2)}, ${fadeIn.opacity.toFixed(2)})`);
        }
        shown = -1;
        prevHand = null;
        continue;
      }
      if (fadeIn) {
        // On the way up and down only the lips drawing crossfades in, over the rest drawing.
        fading += 1;
        assert(at === 0 && fadeIn.file === sipArm.file, `${id} ${how}: the lips drawing crossfades in over the rest drawing (${fadeIn.file})`);
        assert(equalPower(arm.opacity, fadeIn.opacity), `${id} ${how}: the two drawings crossfade (${arm.opacity.toFixed(2)}, ${fadeIn.opacity.toFixed(2)})`);
      } else {
        assert(arm.opacity > 0.999, `${id} ${how}: a drawing on its own is opaque (${arm.opacity.toFixed(2)})`);
      }
      // Neither drawing travels in between: each stays where it is drawn (breathing, tipped at the lips).
      const hand = probeHand(rig, id, spec, "armNear");
      if (at === shown && prevHand) assert(Math.hypot(hand.x - prevHand.x, hand.y - prevHand.y) < 1, `${id} ${how}: the drawn arm stays where it is drawn`);
      if (at !== shown && shown >= 0) swaps += 1;
      shown = at;
      prevHand = { x: hand.x, y: hand.y };
      if (arm.spec.file === sipArm.file) {
        sipping += 1;
        assert(held.forearmInFront, `${id} ${how}: the hand and its cup draw in front of the face`);
      } else {
        lowered += 1;
      }
    }
    assert(sipping > 20 && lowered > 20 && swaps >= 1, `${id} ${how}: she lifts the cup and lowers it again (${sipping}, ${lowered}, ${swaps} swaps)`);
    assert(fading > 8, `${id} ${how}: the two drawings crossfade on the way (${fading} frames)`);
    assert(taking > 2, `${id} ${how}: the rest drawing crossfades in as she takes the cup (${taking} frames)`);
    rig.destroy();
  }

  // An idle yawn still covers the mouth with the empty hand (accelerate test cadence to reach a yawn quickly).
  const idle = createRig(manifest, id, makeStubLoader(phase4Files(spec)), (s) => ({
    ...s,
    personality: { ...s.personality, gestureEveryS: 8 },
  }));
  let yawning = 0;
  for (let i = 0; i < 4500 && yawning < 4; i += 1) {
    idle.update(baseFrame({ dt: 1 / 15 }));
    if (idle.probe().gesture !== "yawn") continue;
    const file = idle.partPose("armNear")!.spec.file;
    assert(!cupFiles.includes(file), `${id}: a yawn never shows the cup`);
    if (file === mouthArm.file) yawning += 1;
  }
  assert(yawning >= 4, `${id}: the yawn uses the empty mouth arm (${yawning} frames)`);
  idle.destroy();
}

function testOpenPalmRaiseInFront(manifest: RigManifest): void {
  for (const id of ["gemini", "claude", "gpt", "grok", "deepseek"] as const) {
    const spec = manifest.characters[id];
    assert(spec !== undefined, `missing ${id}`);
    const raiseDeg = spec.armVariants.openArmNear?.raiseDeg ?? null;
    assert(raiseDeg !== null && raiseDeg < 0, `${id} openArmNear.raiseDeg must be calibrated to a forward raise`);
    const openFile = spec.armVariants.openArmNear?.file;
    assert(openFile !== undefined, `${id} needs openArmNear`);
    for (const pose of ["approval", "celebrate"] as const) {
      const rest = createRig(manifest, id, makeStubLoader(openPalmFiles(spec)), undefined, { idleGestures: false });
      for (let i = 0; i < 40; i += 1) rest.update(baseFrame());
      const restHand = probeHand(rest, id, spec, "armNear");
      rest.destroy();
      const rig = createRig(manifest, id, makeStubLoader(openPalmFiles(spec)), undefined, { idleGestures: false });
      assert(Math.abs(rig.raiseNearDeg - raiseDeg) < 1e-9, `${id} rig must use its calibrated raise angle`);
      if (pose === "celebrate") rig.triggerCelebration();
      let checked = 0;
      let liftSum = 0;
      for (let i = 0; i < 110; i += 1) {
        rig.update(baseFrame({ mood: pose === "approval" ? "awaiting_approval" : "ready_hot" }));
        const hand = probeHand(rig, id, spec, "armNear");
        if (hand.file !== openFile || i < 40) continue;
        checked += 1;
        liftSum += hand.above - restHand.above;
        assert(hand.forward > 12, `${id} ${pose}: the raised palm stays well ahead of the shoulder (${hand.forward.toFixed(1)})`);
      }
      assert(checked > 20, `${id} ${pose}: open palm must stay raised long enough to check (${checked} frames)`);
      assert(liftSum / checked > 10, `${id} ${pose}: the palm must lift clearly above its rest height (${(liftSum / checked).toFixed(1)} rig px)`);
      rig.destroy();
    }
  }

  // Round 7 P2-1: Drive Claude seated back-view raise & lower directly through `CharacterLayer.update(...)`
  // in BOTH facings (+1 via faceDir=(0,-1), -1 via faceDir=(-1,0)), asserting the back arm keeps its slot
  // between torso and hair, with `getTransparentSortKey` matching live mesh depth on every frame.
  {
    const claudeSpec = manifest.characters.claude!;
    const backFiles = new Set([claudeSpec.armVariants.backArmNear!.file, claudeSpec.armVariants.raisedBackArmNear!.file]);
    const stubLoader = makeStubLoader(phase4Files(claudeSpec)) as unknown as AssetPackLoader;
    const furniture = getFurnitureManifest("fantasy");
    const palette = resolveCampusPalette();

    const baseProj = seedProjects("en")[0]!;
    const baseClaudeSeat = seedSeats("en").find((s) => s.canonicalModelFamily === "claude")!;

    const makeSnap = (awaitingApproval: boolean): CampusSnapshot => ({
      daemonEpoch: 1,
      schemaVersion: 1,
      tiles: [{ gx: 2, gz: 2, tileKind: "tile_wood", variant: null }],
      objects: [
        {
          id: "desk-depth-test",
          kind: "coding_desk",
          assetId: "coding_desk",
          gx: 2,
          gz: 2,
          rot: 0,
          projectId: baseProj.id,
          metadata: {},
        },
      ],
      projects: [baseProj],
      seats: [
        {
          ...baseClaudeSeat,
          seatId: "seat-claude-depth",
          projectId: baseProj.id,
          seatObjectId: "desk-depth-test",
          autonomyMode: "work_focused",
        },
      ],
      runtimes: [
        {
          seatId: "seat-claude-depth",
          transport: "connected",
          binding: "bound",
          fence: { daemonEpoch: 1, connGen: 1, harnessSessionId: null },
          userPaused: false,
          activeOperation: null,
          pendingApprovals: [],
          writerLease: null,
          authState: { kind: "ok" },
          subagents: [],
          derivedAnimation: awaitingApproval ? "awaiting_approval" : "ready_hot",
          updatedAt: "2026-12-01T00:00:00Z",
        },
      ],
      generatedAt: "2026-12-01T00:00:00Z",
    });

    for (const { facing, faceDir } of [
      { facing: 1 as const, faceDir: { gx: 0, gz: -1 } },
      { facing: -1 as const, faceDir: { gx: -1, gz: 0 } },
    ]) {
      const layer = new CharacterLayer({
        loader: stubLoader,
        rigs: manifest,
        proj: DEFAULT_ISO,
        palette,
        shadow: { color: 0x000000, alpha: 0.2 },
      });
      const home: SeatHome = {
        objectId: "desk-depth-test",
        point: { gx: 2.5, gz: 2.5 },
        placement: {
          point: { gx: 2.5, gz: 2.5 },
          isBack: true,
          facing,
          sitOffsetPx: { x: 0, y: 0 },
          seatedPose: true,
          crewOrigin: { gx: 2.5, gz: 2.5 },
          faceDir,
          workStyle: "typing",
          stationKind: "coding_desk",
        },
      };
      const homes = new Map<string, SeatHome>([["seat-claude-depth", home]]);
      const frameCtx = {
        dt: 1 / 60,
        reduceMotion: false,
        project: () => ({ x: 400, y: 300, depth: 0, inFront: true }),
        viewport: { width: 800, height: 600 },
      };

      // Warm up seated back view in ready_hot.
      layer.sync(indexScene(makeSnap(false), furniture), homes);
      for (let i = 0; i < 40; i += 1) layer.update({ ...frameCtx, reduceMotion: i === 0 });
      const rig = layer.getLeadRig("seat-claude-depth");
      assert(rig !== null && rig.probe().back && rig.probe().facing === facing, `CharacterLayer seated back setup facing=${facing}`);

      const assertSlot = (label: string): number => {
        const arm = rig.partPose("armNear");
        const head = rig.partPose("head");
        const torso = rig.partPose("torso");
        assert(arm !== null && head !== null && torso !== null, "CharacterLayer back arm, head & torso must exist");
        assert(backFiles.has(arm.spec.file), `facing=${facing} ${label}: back view keeps back arm art (${arm.spec.file})`);
        const z = (pose: typeof arm): number => pose.mesh.matrix.elements[14]!;
        const key = (pose: typeof arm): number => getTransparentSortKey(pose.mesh.children[0]!)?.depth ?? Number.NaN;
        assert(z(torso) < z(arm) && z(arm) < z(head), `facing=${facing} ${label}: arm mesh sits between torso and hair`);
        assert(key(torso) < key(arm) && key(arm) < key(head), `facing=${facing} ${label}: transparent sort key lagged mesh depth`);
        return probeHand(rig, "claude", claudeSpec, "armNear").above;
      };
      const rest = assertSlot("rest");
      layer.sync(indexScene(makeSnap(true), furniture), homes);
      let raised = rest;
      for (let i = 0; i < 90; i += 1) {
        layer.update(frameCtx);
        raised = Math.max(raised, assertSlot(`raise f${i}`));
      }
      assert(raised > 25 && raised > rest + 40, `CharacterLayer.update facing=${facing} must lift the back hand (${rest.toFixed(1)} to ${raised.toFixed(1)})`);
      layer.sync(indexScene(makeSnap(false), furniture), homes);
      let lowered = raised;
      for (let i = 0; i < 150; i += 1) {
        layer.update(frameCtx);
        lowered = assertSlot(`lower f${i}`);
      }
      assert(lowered < raised - 40, `CharacterLayer.update facing=${facing} must lower the back hand again (${lowered.toFixed(1)})`);
      layer.destroy();
    }
  }
}

const ALL_THEMES: readonly GuildTheme[] = ["modern", "cyberpunk", "fantasy"];
const ALL_MOODS: readonly LightingMood[] = ["morning", "afternoon", "lantern-evening"];

/** Only cutouts mark the stencil. A faint blended edge must leave the underlying lighting intact. */
function testFocusWash(): void {
  const tex = makeStubTexture();
  const art = spriteArtMaterials(tex);
  assert(art.cutout.stencilWrite && art.cutout.stencilRef === 0 && art.cutout.stencilZPass === ReplaceStencilOp, "art planes write 0 into the stencil");
  assert(!art.edge.stencilWrite, "a furniture edge cannot clear the focus of a character behind it");
  const character = characterMaterials(tex, 0xffffff, createCharacterShadeUniforms());
  assert(
    character.cutout.stencilWrite && character.cutout.stencilRef === FOCUS_STENCIL && character.cutout.stencilZPass === ReplaceStencilOp,
    "the character cutout marks the focus stencil",
  );
  assert(!character.edge.stencilWrite, "a character edge cannot brighten the background");
  const quad = new SpriteQuad(new BufferGeometry(), "desk.webp", tex);
  quad.setFocus(true);
  assert(quad.cutout.material.stencilRef === FOCUS_STENCIL && !quad.edge.material.stencilWrite, "only the clickable cutout marks focus");
  quad.setOpacity(0.3);
  assert(!quad.cutout.visible && !quad.edge.material.stencilWrite, "a see-through plane leaves the stencil untouched");
  quad.setOpacity(1);
  assert(quad.cutout.visible && quad.cutout.material.stencilWrite && !quad.edge.material.stencilWrite, "restoring opacity keeps edges out of the stencil");
  quad.setFocus(false);
  const refOf = (material: MeshBasicMaterial): number => material.stencilRef;
  assert(refOf(quad.cutout.material) === 0 && !quad.edge.material.stencilWrite, "the focus mark clears");
  quad.dispose();

  const washes = (rig: LightingRig): Array<Mesh<BufferGeometry, ShaderMaterial>> =>
    rig.root.children.filter((child): child is Mesh<BufferGeometry, ShaderMaterial> => child instanceof Mesh && child.material instanceof ShaderMaterial);
  const strength = (mesh: Mesh<BufferGeometry, ShaderMaterial>): number => {
    const f = mesh.material.uniforms.factor?.value as Vector3;
    return 3 - f.x - f.y - f.z;
  };
  const plain = new LightingRig(tex, "fantasy");
  plain.setMood("lantern-evening", true);
  const only = washes(plain);
  assert(only.length === 1 && only[0]?.material.stencilWrite === false, "without a stencil buffer there is one wash and no stencil test");
  plain.destroy();

  for (const theme of ALL_THEMES) {
    for (const mood of ALL_MOODS) {
      const tag = `${theme}/${mood}`;
      const rig = new LightingRig(tex, theme, true);
      rig.setMood(mood, true);
      const all = washes(rig);
      const main = all.find((mesh) => mesh.material.stencilFunc === NotEqualStencilFunc);
      const focus = all.find((mesh) => mesh.material.stencilFunc === EqualStencilFunc);
      assert(all.length === 2 && main !== undefined && focus !== undefined, `${tag}: a main wash and a focus wash`);
      assert(main.material.stencilWriteMask === 0 && focus.material.stencilWriteMask === 0, `${tag}: the washes only test the stencil`);
      assert(main.material.stencilRef === FOCUS_STENCIL && focus.material.stencilRef === FOCUS_STENCIL, `${tag}: both washes test the focus mark`);
      const lifted = strength(main) - strength(focus);
      if (mood === "lantern-evening") {
        assert(lifted > 0.3 && strength(focus) > 0, `${tag}: focus pixels get a clearly lighter but still dusky wash (${lifted.toFixed(3)})`);
      } else if (theme === "cyberpunk") {
        assert(lifted > 0, `${tag}: the night-painted loft lifts focus pixels a little`);
      } else {
        assert(Math.abs(lifted) < 1e-9, `${tag}: day looks wash everything alike`);
      }
      rig.destroy();
    }
  }
}

function rimSum(s: CharacterLightSample): number {
  return s.rimR + s.rimG + s.rimB;
}

function testLightingCalibrationAllCombos(): void {
  const glowTex = makeStubTexture();
  for (const theme of ALL_THEMES) {
    for (const mood of ALL_MOODS) {
      const tag = `${theme}/${mood}`;
      const lighting = new LightingRig(glowTex, theme);
      lighting.setMood(mood, true);
      lighting.update(0, true);
      lighting.setGlowPoints([
        { position: { x: 2, y: 1.2, z: 0 }, radius: 1.2, hue: "primary" },
        { position: { x: -2, y: 1.2, z: 0 }, radius: 1.2, hue: "secondary" },
      ]);
      const far = lighting.sampleCharacterLight({ x: 30, y: 0, z: 30 }, createNeutralLightSample());
      const nearP = lighting.sampleCharacterLight({ x: 1.6, y: 0, z: 0.2 }, createNeutralLightSample());
      const nearS = lighting.sampleCharacterLight({ x: -1.6, y: 0, z: 0.2 }, createNeutralLightSample());
      // Display-space luminance of the character key (the room only gets the shared mood wash).
      const key = 0.2126 * srgbFromLinear(far.ambientR) + 0.7152 * srgbFromLinear(far.ambientG) + 0.0722 * srgbFromLinear(far.ambientB);
      assert(far.saturation >= 0.93 && far.saturation <= 1.06, `${tag}: saturation ${far.saturation} must stay vivid (muddy below 0.93)`);
      assert(Math.abs(far.rimDirX * far.rimDirX + far.rimDirY * far.rimDirY - 1) < 1e-6, `${tag}: rim direction must be a unit vector`);
      if (theme === "cyberpunk") {
        assert(key >= 0.62 && key <= 0.78, `${tag}: neon key ${key.toFixed(3)} must sit between muddy (< 0.62) and sticker pop (> 0.78)`);
        assert(far.ambientB > far.ambientR * 1.4 && far.ambientB > far.ambientG, `${tag}: ambient must stay cool (zero warm sticker pop)`);
        assert(nearP.rimB > nearP.rimR && nearP.rimG > nearP.rimR, `${tag}: primary lamp must cast a cyan rim`);
        assert(nearS.rimR > nearS.rimG * 2, `${tag}: secondary lamp must cast a magenta rim`);
        assert(rimSum(nearP) >= 0.6 && rimSum(nearS) >= 0.45, `${tag}: neon rims must be crisp (${rimSum(nearP).toFixed(3)} / ${rimSum(nearS).toFixed(3)})`);
      } else if (mood === "lantern-evening") {
        assert(key >= 0.82, `${tag}: evening key ${key.toFixed(3)} must not double-darken under the dusk wash`);
        assert(nearP.rimR > nearP.rimG && nearP.rimG > nearP.rimB, `${tag}: lantern rim must be warm gold`);
        assert(rimSum(nearP) >= 0.8, `${tag}: lantern rim must glow (${rimSum(nearP).toFixed(3)})`);
      } else {
        assert(key >= 0.9, `${tag}: daylight key ${key.toFixed(3)} must stay soft and balanced`);
        assert(rimSum(far) <= 0.5 && rimSum(nearP) <= 0.5, `${tag}: daylight rim must stay soft`);
      }
      lighting.destroy();
    }
  }
  glowTex.dispose();
}

function testRimLightContinuity(): void {
  const glowTex = makeStubTexture();
  for (const theme of ALL_THEMES) {
    for (const mood of ALL_MOODS) {
      const tag = `${theme}/${mood}`;
      const lighting = new LightingRig(glowTex, theme);
      lighting.setMood(mood, true);
      lighting.update(0, true);
      // A cyan and a magenta neon (or two lanterns) 7 tiles apart: walk from far outside one lamp's
      // range, past both lamps, through the midpoint tie and out again.
      lighting.setGlowPoints([
        { position: { x: -3.5, y: 1.2, z: 0 }, radius: 1.2, hue: "primary" },
        { position: { x: 3.5, y: 1.2, z: 0 }, radius: 1.2, hue: "secondary" },
      ]);
      const prev = createNeutralLightSample();
      const cur = createNeutralLightSample();
      lighting.sampleCharacterLight({ x: -16, y: 0, z: 0.4 }, prev);
      const stepTiles = 0.02;
      let maxRimStep = 0;
      let maxDirStep = 0;
      for (let x = -16 + stepTiles; x <= 16; x += stepTiles) {
        lighting.sampleCharacterLight({ x, y: 0, z: 0.4 }, cur);
        maxRimStep = Math.max(maxRimStep, Math.abs(cur.rimR - prev.rimR), Math.abs(cur.rimG - prev.rimG), Math.abs(cur.rimB - prev.rimB));
        maxDirStep = Math.max(maxDirStep, Math.hypot(cur.rimDirX - prev.rimDirX, cur.rimDirY - prev.rimDirY));
        Object.assign(prev, cur);
      }
      // 0.02 tiles is ~1 frame of walking: no visible jump in rim colour or direction anywhere.
      assert(maxRimStep < 0.03, `${tag}: rim colour popped by ${maxRimStep.toFixed(4)} in one 0.02-tile step`);
      assert(maxDirStep < 0.06, `${tag}: rim direction popped by ${maxDirStep.toFixed(4)} in one 0.02-tile step`);
      lighting.destroy();
    }
  }

  // P2-3: Opposing-key walk fixture in normal-motion Cyberpunk evening across the exact cancellation point
  // `(1.562706, 0.55, 0.784889)` at both 0.002-tile and 0.02-tile steps -> zero 180-deg flip!
  {
    const lighting = new LightingRig(glowTex, "cyberpunk");
    lighting.setMood("lantern-evening", true);
    lighting.update(1 / 60, false);
    lighting.setGlowPoints([{ position: { x: 1.562706, y: 0.55, z: 0.784889 }, radius: 1.2, hue: "primary" }]);
    for (const step of [0.002, 0.02]) {
      const sample = createNeutralLightSample();
      lighting.sampleCharacterLight({ x: -4, y: 0, z: 0.784889 }, sample);
      let prevDirX = sample.rimDirX;
      let prevDirY = sample.rimDirY;
      let prevR = sample.rimR;
      let prevG = sample.rimG;
      let prevB = sample.rimB;
      let maxDirJump = 0;
      let maxRimJump = 0;
      for (let x = -4 + step; x <= 6; x += step) {
        lighting.sampleCharacterLight({ x, y: 0, z: 0.784889 }, sample);
        const uLen = Math.hypot(sample.rimDirX, sample.rimDirY);
        assert(Math.abs(uLen - 1) < 1e-5, `opposing-key walk rimDir must stay unit-length (got ${uLen})`);
        maxDirJump = Math.max(maxDirJump, Math.hypot(sample.rimDirX - prevDirX, sample.rimDirY - prevDirY));
        maxRimJump = Math.max(maxRimJump, Math.abs(sample.rimR - prevR), Math.abs(sample.rimG - prevG), Math.abs(sample.rimB - prevB));
        prevDirX = sample.rimDirX;
        prevDirY = sample.rimDirY;
        prevR = sample.rimR;
        prevG = sample.rimG;
        prevB = sample.rimB;
      }
      assert(maxDirJump < 0.06, `cyberpunk opposing-key walk (step=${step}) flipped rimDir by ${maxDirJump.toFixed(4)}`);
      assert(maxRimJump < 0.03, `cyberpunk opposing-key walk (step=${step}) jumped rim colour by ${maxRimJump.toFixed(4)}`);
    }

    // Round 6 P2-2: Two opposing glows at `(-0.83, 0.55, -5.94)` and `(0.83, 0.55, 5.94)` stepping
    // `(0, 0, 0) -> (0.002, 0, 0)` must fade smoothly through cancellation with < 0.03 rim brightness jump!
    lighting.setGlowPoints([
      { position: { x: -0.83, y: 0.55, z: -5.94 }, radius: 1.2, hue: "primary" },
      { position: { x: 0.83, y: 0.55, z: 5.94 }, radius: 1.2, hue: "secondary" },
    ]);
    const twoGlowSample = createNeutralLightSample();
    lighting.sampleCharacterLight({ x: 0, y: 0, z: 0 }, twoGlowSample);
    const r0 = twoGlowSample.rimR;
    const g0 = twoGlowSample.rimG;
    const b0 = twoGlowSample.rimB;
    lighting.sampleCharacterLight({ x: 0.002, y: 0, z: 0 }, twoGlowSample);
    const jump = Math.max(
      Math.abs(twoGlowSample.rimR - r0),
      Math.abs(twoGlowSample.rimG - g0),
      Math.abs(twoGlowSample.rimB - b0),
    );
    assert(jump < 0.03, `two opposing glows jumped rim brightness by ${jump.toFixed(4)} across 0.002 tiles`);

    // Round 7 P2-2: Unequal opposing glows at `(4.6, 0.55, -1.9)` and `(-5.29, 0.55, 2.185)` stepping
    // `(-0.001, 0, 0) -> (0.001, 0, 0)` across the +/-pi antiparallel branch must stay smooth (< 0.01)!
    lighting.setGlowPoints([
      { position: { x: 4.6, y: 0.55, z: -1.9 }, radius: 1.2, hue: "primary" },
      { position: { x: -5.29, y: 0.55, z: 2.185 }, radius: 1.2, hue: "secondary" },
    ]);
    const unequalSample = createNeutralLightSample();
    lighting.sampleCharacterLight({ x: -0.001, y: 0, z: 0 }, unequalSample);
    const ur0 = unequalSample.rimR;
    const ug0 = unequalSample.rimG;
    const ub0 = unequalSample.rimB;
    lighting.sampleCharacterLight({ x: 0.001, y: 0, z: 0 }, unequalSample);
    const unequalJump = Math.max(
      Math.abs(unequalSample.rimR - ur0),
      Math.abs(unequalSample.rimG - ug0),
      Math.abs(unequalSample.rimB - ub0),
    );
    assert(unequalJump < 0.01, `unequal opposing glows jumped rim brightness by ${unequalJump.toFixed(5)} across 0.002 tiles`);
    lighting.destroy();
  }
  glowTex.dispose();
}

function testCharacterLayerFallbackReturnIntegration(manifest: RigManifest): void {
  const palette = resolveCampusPalette();
  const furniture = getFurnitureManifest("fantasy");
  const layer = new CharacterLayer({
    loader: makeStubLoader(new Set()) as unknown as AssetPackLoader,
    rigs: manifest,
    proj: DEFAULT_ISO,
    palette,
    shadow: { color: 0x000000, alpha: 0.2 },
  });
  const baseProj = seedProjects("en")[0]!;
  const baseClaudeSeat = seedSeats("en").find((s) => s.canonicalModelFamily === "claude")!;
  const seatId = "seat-claude-fallback";
  const snap: CampusSnapshot = {
    daemonEpoch: 1,
    schemaVersion: 1,
    tiles: [],
    objects: [],
    projects: [baseProj],
    seats: [
      {
        ...baseClaudeSeat,
        seatId,
        projectId: baseProj.id,
        seatObjectId: null,
        autonomyMode: "living",
      },
    ],
    runtimes: [
      {
        seatId,
        transport: "connected",
        binding: "bound",
        fence: { daemonEpoch: 1, connGen: 1, harnessSessionId: null },
        userPaused: false,
        activeOperation: null,
        pendingApprovals: [],
        writerLease: null,
        authState: { kind: "ok" },
        subagents: [],
        derivedAnimation: "ready_hot",
        updatedAt: "2026-12-01T00:00:00Z",
      },
    ],
    generatedAt: "2026-12-01T00:00:00Z",
  };
  const homes = new Map<string, SeatHome>([
    [
      seatId,
      {
        objectId: null,
        point: { gx: 4.5, gz: 0.5 },
        placement: {
          point: { gx: 4.5, gz: 0.5 },
          isBack: false,
          facing: 1,
          sitOffsetPx: { x: 0, y: 0 },
          seatedPose: false,
          crewOrigin: { gx: 4.5, gz: 0.5 },
          faceDir: { gx: 0, gz: 1 },
          workStyle: "typing",
          stationKind: "coding_desk",
        },
      },
    ],
  ]);
  const index = indexScene(snap, furniture);
  const walkable = new Set<string>();
  for (let gx = 0; gx <= 4; gx += 1) {
    walkable.add(`${gx},0`);
    walkable.add(`${gx},1`);
  }
  const baseWorld = {
    walkable,
    blocked: new Set<string>(["2,0"]),
    spots: [
      {
        objectId: "lounge-left",
        assetId: "prop_aquarium",
        tile: { gx: 0, gz: 0 },
        point: { gx: 0.5, gz: 0.5 },
        faceDir: { gx: 0, gz: 1 },
      },
    ],
  };
  const frameCtx = {
    dt: 1 / 30,
    reduceMotion: false,
    project: () => ({ x: 400, y: 300, depth: 0, inFront: true }),
    viewport: { width: 800, height: 600 },
  };
  const at = (gx: number, gz: number): boolean => {
    const p = layer.getSeatGridPoint(seatId);
    return p !== null && Math.hypot(p.gx - gx, p.gz - gz) < 0.08;
  };
  const tickUntil = (maxFrames: number, done: () => boolean, each?: () => void): void => {
    for (let i = 0; i < maxFrames && !done(); i += 1) {
      layer.update(frameCtx);
      each?.();
    }
  };

  // 1. Stroll to the left-side lounge prop via row 1 detour around (2,0).
  layer.setIdleWorld(baseWorld);
  layer.sync(index, homes);
  tickUntil(3000, () => at(0.5, 0.5));
  assert(at(0.5, 0.5), "CharacterLayer fallback integration: seat must reach left-side stroll spot");

  // 2. Pause for Build Mode while wall (2,0)+(2,1) & home (4,0) block direct return -> completes fallback at (1,0).
  layer.setIdlePausedForBuild(true);
  layer.setIdleWorld({ ...baseWorld, blocked: new Set<string>(["2,0", "2,1", "4,0"]) });
  layer.sync(index, homes);
  tickUntil(240, () => at(1.5, 0.5));
  assert(at(1.5, 0.5), "CharacterLayer fallback integration: seat must complete fallback at (1.5, 0.5)");
  for (let i = 0; i < 10; i += 1) layer.update(frameCtx);

  // 3. Clear (4,0) while wall (2,0)+(2,1) stays closed -> sync() must hand off via markSeatNeedsReturn and hold at (1.5, 0.5).
  layer.setIdleWorld({ ...baseWorld, blocked: new Set<string>(["2,0", "2,1"]) });
  layer.sync(index, homes);
  tickUntil(120, () => false, () => {
    assert(at(1.5, 0.5), "CharacterLayer fallback integration: seat must hold behind closed wall");
  });

  // 4. Open (2,1) -> seat must return to home (4.5, 0.5) via row 1 BFS detour, never entering (2,0).
  layer.setIdleWorld(baseWorld);
  layer.sync(index, homes);
  let sawDetour = false;
  tickUntil(360, () => at(4.5, 0.5), () => {
    const p = layer.getSeatGridPoint(seatId);
    assert(p !== null, "CharacterLayer fallback integration: seat grid point must remain defined");
    assert(!(Math.floor(p.gx) === 2 && Math.floor(p.gz) === 0), "CharacterLayer fallback integration: seat crossed wall (2,0)");
    if (Math.floor(p.gz) === 1) sawDetour = true;
  });
  assert(sawDetour && at(4.5, 0.5), "CharacterLayer fallback integration: seat must return home via row 1 BFS detour");

  layer.destroy();
}

/**
 * Drop-near-furniture through the real CharacterLayer: a drop at P = (0,0) beside a sofa whose free spot
 * S = (2,1) sits across the sofa's (1,0)+(2,0) footprint (3 steps around it via row 1).
 */
function testCharacterLayerDropLoungeIntegration(manifest: RigManifest): void {
  const layer = new CharacterLayer({
    loader: makeStubLoader(new Set()) as unknown as AssetPackLoader,
    rigs: manifest,
    proj: DEFAULT_ISO,
    palette: resolveCampusPalette(),
    shadow: { color: 0x000000, alpha: 0.2 },
  });
  const furniture = getFurnitureManifest("fantasy");
  const baseProj = seedProjects("en")[0]!;
  const baseSeat = seedSeats("en").find((s) => s.canonicalModelFamily === "claude")!;
  const seatId = "seat-claude-drop";
  const indexWith = (derivedAnimation: DerivedAnimationState, autonomyMode: "living" | "work_focused" = "work_focused") =>
    indexScene(
      {
        daemonEpoch: 1,
        schemaVersion: 1,
        tiles: [],
        objects: [],
        projects: [baseProj],
        seats: [{ ...baseSeat, seatId, projectId: baseProj.id, seatObjectId: null, autonomyMode }],
        runtimes: [
          {
            seatId,
            transport: "connected",
            binding: "bound",
            fence: { daemonEpoch: 1, connGen: 1, harnessSessionId: null },
            userPaused: false,
            activeOperation: null,
            pendingApprovals: [],
            writerLease: null,
            authState: { kind: "ok" },
            subagents: [],
            derivedAnimation,
            updatedAt: "2026-12-01T00:00:00Z",
          },
        ],
        generatedAt: "2026-12-01T00:00:00Z",
      },
      furniture,
    );
  const homes = new Map<string, SeatHome>([[seatId, { objectId: null, point: { gx: 3.5, gz: 2.5 }, placement: null }]]);
  const walkable = new Set<string>();
  const tiles: Array<{ gx: number; gz: number }> = [];
  const placementOf = (id: string): unknown =>
    (layer as unknown as { entities: Map<string, { placement: unknown }> }).entities.get(id)?.placement ?? null;
  for (let gx = 0; gx < 4; gx += 1) {
    for (let gz = 0; gz < 3; gz += 1) {
      walkable.add(`${gx},${gz}`);
      tiles.push({ gx, gz });
    }
  }
  const blocked = new Set<string>(["1,0", "2,0"]);
  layer.setIdleWorld({
    walkable,
    blocked,
    spots: [{ objectId: "obj-sofa", assetId: "prop_sofa", tile: { gx: 2, gz: 1 }, point: { gx: 2.5, gz: 1.5 }, faceDir: { gx: 0, gz: -1 } }],
  });
  const frameCtx = {
    dt: 1 / 30,
    reduceMotion: false,
    project: () => ({ x: 400, y: 300, depth: 0, inFront: true }),
    viewport: { width: 800, height: 600 },
  };
  const dropPoint = { gx: 0.5, gz: 0.5 };
  const floorLanding = {
    point: dropPoint,
    home: { home: { objectId: null, point: dropPoint, placement: null }, kind: "floor" as const },
    mode: "direct" as const,
  };
  const pos = () => layer.getSeatGridPoint(seatId)!;
  const at = (p: { gx: number; gz: number }): boolean => Math.hypot(pos().gx - p.gx, pos().gz - p.gz) < 0.08;
  const notThroughSofa = (label: string): void => {
    const p = pos();
    assert(!blocked.has(`${Math.floor(p.gx)},${Math.floor(p.gz)}`), `${label}: walked through the sofa at (${p.gx.toFixed(2)}, ${p.gz.toFixed(2)})`);
  };
  const ready = indexWith("ready_hot");
  layer.sync(ready, homes);
  for (let i = 0; i < 5; i += 1) layer.update(frameCtx);

  // 1. Work arrives while she is still falling onto the drop point: she must never walk to the sofa.
  layer.beginSeatDrag(seatId, { x: 3.5, y: 0, z: 2.5 });
  layer.moveDrag({ x: 0.5, y: 1.2, z: 0.5 }, 0);
  layer.endDrag(floorLanding);
  layer.update(frameCtx);
  assert(layer.landingBlockedCells("seat-other").has("2,1"), "drop visit destination is taken for other landings");
  layer.sync(indexWith("running_turn"), homes);
  for (let i = 0; i < 240; i += 1) {
    layer.update(frameCtx);
    assert(at(dropPoint), `work during the landing keeps her at the drop point (frame ${i})`);
  }

  // 2. Free again, a fresh drop visits S around the sofa; her vacant drop point and S are taken for others.
  layer.sync(ready, homes);
  layer.beginSeatDrag(seatId, { x: 0.5, y: 0, z: 0.5 });
  layer.moveDrag({ x: 0.5, y: 0, z: 0.5 }, 0);
  layer.endDrag(floorLanding);
  for (let i = 0; i < 900 && !at({ gx: 2.5, gz: 1.5 }); i += 1) {
    layer.update(frameCtx);
    notThroughSofa("drop visit");
  }
  assert(at({ gx: 2.5, gz: 1.5 }), "the drop visit reaches the sofa spot");
  const takenForOthers = layer.landingBlockedCells("seat-other");
  assert(takenForOthers.has("2,1") && takenForOthers.has("0,0"), "her spot and her vacant drop point are both taken");
  const ownCells = layer.landingBlockedCells(seatId);
  assert(!ownCells.has("2,1") && !ownCells.has("0,0"), "she may land on her own cells");
  const isFree = (gx: number, gz: number): boolean => walkable.has(`${gx},${gz}`) && !blocked.has(`${gx},${gz}`) && !takenForOthers.has(`${gx},${gz}`);
  const shifted = nearestFreeFloorPoint(dropPoint, tiles, isFree, { minGx: 0, minGz: 0, maxGx: 4, maxGz: 3 });
  assert(!(Math.floor(shifted.gx) === 0 && Math.floor(shifted.gz) === 0), "another character dropped on her drop point lands beside it");
  const onHer = nearestFreeFloorPoint({ gx: 2.5, gz: 1.5 }, tiles, isFree, { minGx: 0, minGz: 0, maxGx: 4, maxGz: 3 });
  assert(!(Math.floor(onHer.gx) === 2 && Math.floor(onHer.gz) === 1), "another character dropped on her lands beside her");

  // 3. Picked up at the sofa and the drag cancelled: she walks back to P around the sofa, never through it.
  layer.beginSeatDrag(seatId, { x: 2.5, y: 0, z: 1.5 });
  layer.moveDrag({ x: 1.5, y: 0, z: 0.5 }, 0);
  layer.endDrag(null);
  layer.sync(ready, homes);
  for (let i = 0; i < 900 && !at(dropPoint); i += 1) {
    layer.update(frameCtx);
    notThroughSofa("cancelled re-drag");
  }
  assert(at(dropPoint), "a cancelled re-drag walks her back to her drop point");

  // 4. A Living seat at her desk starts a stroll and a work snapshot lands within a step of home: she
  //    settles back into her station placement (works at the desk) instead of standing beside it.
  const deskPoint = { gx: 3.5, gz: 2.5 };
  const deskPlacement = {
    point: deskPoint,
    isBack: false,
    facing: 1 as const,
    sitOffsetPx: { x: 0, y: 0 },
    seatedPose: false,
    crewOrigin: deskPoint,
    faceDir: { gx: 0, gz: -1 },
    workStyle: "typing" as const,
    stationKind: "coding_desk" as const,
  };
  const deskHomes = new Map<string, SeatHome>([[seatId, { objectId: null, point: deskPoint, placement: deskPlacement }]]);
  const livingIndex = (derivedAnimation: DerivedAnimationState) => indexWith(derivedAnimation, "living");
  layer.clearPendingHome(seatId);
  layer.sync(livingIndex("ready_hot"), deskHomes);
  layer.restoreSeatHome(seatId);
  assert(placementOf(seatId) !== null, "she starts seated at her desk");
  for (let i = 0; i < 30 * 90 && placementOf(seatId) !== null; i += 1) layer.update(frameCtx);
  assert(placementOf(seatId) === null, "a stroll starts within 90 s");
  assert(Math.hypot(pos().gx - deskPoint.gx, pos().gz - deskPoint.gz) <= 0.14, "she is still within a step of the desk");
  layer.sync(livingIndex("running_turn"), deskHomes);
  for (let i = 0; i < 100; i += 1) layer.update(frameCtx);
  assert(placementOf(seatId) !== null, "work restores her station placement");
  assert(at(deskPoint), "she is back on her desk point");
  layer.destroy();
}

function testWorkAndMiniArms(manifest: RigManifest): void {
  for (const id of ["gemini", "claude", "gpt", "grok", "deepseek"]) {
    const spec = manifest.characters[id];
    assert(spec !== undefined, `missing ${id} rig`);
    for (const back of [false, true]) {
      for (const facing of [1, -1] as const) {
        for (const mini of [false, true]) {
          const rig = createRig(manifest, id, makeStubLoader(phase4Files(spec)), undefined, {
            idleGestures: false,
            compactArms: mini,
          });
          rig.setView(back);
          rig.setFacing(facing);
          rig.update(baseFrame({ reduceMotion: true }));
          let low = Infinity;
          let high = -Infinity;
          for (let frame = 0; frame < 150; frame += 1) {
            // Minis have no desk: they work on the spot.
            rig.update(baseFrame({ mood: "running_turn", station: mini ? null : { seatedPose: true, workStyle: "typing" } }));
            if (frame < 40) continue;
            rig.setDepthOrder(10);
            const torso = rig.partPose("torso");
            assert(torso !== null, `${id}: torso available`);
            for (const name of ["armNear", "armFar"]) {
              const arm = rig.partPose(name);
              assert(arm !== null, `${id}: ${name} available`);
              const swing = arm.ownRotation / DEG;
              const socket = spec[back ? "back" : "front"].parts[name]!;
              assert(swing >= -62 && swing <= Math.max(26, socket.restDeg ?? 0), `${id} ${name}: bounded work swing (${swing} deg)`);
              if (name === "armNear") {
                low = Math.min(low, swing);
                high = Math.max(high, swing);
              }
              assert(Math.abs(Math.abs(arm.posed.tx - torso.posed.tx) - Math.abs(socket.offset.x)) < 8, `${id} ${name}: shoulder stays attached to torso`);
              for (const x of [0, arm.spec.width]) {
                for (const y of [0, arm.spec.height]) {
                  const point = applyPosed(arm.posed, x - arm.spec.pivot.x * arm.spec.width, y - arm.spec.pivot.y * arm.spec.height);
                  assert(Math.abs(point.x - torso.posed.tx) < 124, `${id} ${name}: sleeve stays within seated or mini bounds (${Math.abs(point.x - torso.posed.tx).toFixed(1)})`);
                }
              }
            }
          }
          assert(high - low > 8, `${id} ${mini ? "mini" : "lead"} ${back ? "back" : "front"}: typing hands must visibly move (${(high - low).toFixed(1)} deg)`);
          rig.destroy();
        }
      }
    }
  }
}

/** Lowest point of the chin in each head cutout (measured from the art, normalized, y-down). */
const CHIN: Record<string, readonly [number, number]> = { gemini: [0.63, 0.88], claude: [0.64, 0.82], gpt: [0.64, 0.875], grok: [0.64, 0.84], deepseek: [0.56, 0.845] };
/** Rig px between the chin and the middle of a working hand: less, and the fist props up the jaw. */
const CHIN_CLEARANCE_PX = 20;

/** Hands at work stay well below the chin (the head is drawn over the arms, so a higher hand is cut by the jaw). */
function testWorkingHandsClearTheChin(manifest: RigManifest): void {
  const cases: { label: string; frame: Partial<RigFrameInput> }[] = [{ label: "play", frame: { visit: "play" } }];
  for (const workStyle of ["typing", "reading", "sketching", "writing"] as const) {
    for (const seatedPose of [true, false]) cases.push({ label: `${workStyle} ${seatedPose ? "seated" : "standing"}`, frame: { mood: "running_turn", station: { seatedPose, workStyle } } });
  }
  for (const id of ["gemini", "claude", "gpt", "grok", "deepseek"] as const) {
    const spec = manifest.characters[id];
    assert(spec !== undefined, `missing ${id}`);
    const [chinX, chinY] = CHIN[id]!;
    for (const { label, frame } of cases) {
      const rig = createRig(manifest, id, makeStubLoader(phase4Files(spec)), undefined, { idleGestures: false });
      let lowest = Infinity;
      for (let i = 0; i < 200; i += 1) {
        rig.update(baseFrame({ dt: 1 / 15, ...frame }));
        if (i < 30) continue;
        const head = rig.partPose("head");
        assert(head !== null, `${id}: head exists`);
        const chin = applyPosed(head.posed, (chinX - head.spec.pivot.x) * head.spec.width, (chinY - head.spec.pivot.y) * head.spec.height);
        for (const name of ["armNear", "armFar"] as const) lowest = Math.min(lowest, probeHand(rig, id, spec, name).y - chin.y);
      }
      assert(lowest > CHIN_CLEARANCE_PX, `${id} ${label}: a working hand is under the jaw (${lowest.toFixed(1)} px below the chin)`);
      rig.destroy();
    }
  }
}

function testPerfSpatialHashAndOffscreenSkip(manifest: RigManifest): void {
  // 1. LightingRig spatial hash finds lamps across 9-tile bucket boundaries and ignores distant lamps.
  const glowTex = makeStubTexture();
  const lighting = new LightingRig(glowTex, "cyberpunk");
  lighting.setMood("lantern-evening", true);
  // Put character right across a bucket boundary (x = 8.95 -> bucket 0, lamp at x = 9.2 -> bucket 1, dist ~ 0.25)
  // plus a distant lamp at x = 120 that must not interfere.
  lighting.setGlowPoints([
    { position: { x: 120, y: 1.2, z: 120 }, radius: 1.2, hue: "secondary" },
    { position: { x: 9.2, y: 1.2, z: 0.2 }, radius: 1.2, hue: "primary" },
    { position: { x: 17.1, y: 1.2, z: 0.2 }, radius: 1.2, hue: "secondary" }, // 8.15 tiles away from x=8.95 (bucket 1 -> within RIM_MAX_TILES 8.5)
  ]);
  const nearPrimary = lighting.sampleCharacterLight({ x: 8.95, y: 0, z: 0.2 }, createNeutralLightSample());
  assert(nearPrimary.rimB > nearPrimary.rimR && nearPrimary.rimB > 0.2, "spatial hash must detect cross-boundary cyan lamp");
  const farEmpty = lighting.sampleCharacterLight({ x: 60, y: 0, z: 60 }, createNeutralLightSample());
  assert(farEmpty.rimB < nearPrimary.rimB * 0.6, "distant region with no nearby glows must fall back to baseline rim");
  lighting.destroy();
  glowTex.dispose();

  // 2. CharacterLayer skips sampleLight for off-screen grounded awake characters while still advancing locomotion.
  const palette = resolveCampusPalette();
  const furniture = getFurnitureManifest("fantasy");
  const layer = new CharacterLayer({
    loader: makeStubLoader(new Set()) as unknown as AssetPackLoader,
    rigs: manifest,
    proj: DEFAULT_ISO,
    palette,
    shadow: { color: 0x000000, alpha: 0.2 },
  });
  const baseProj = seedProjects("en")[0]!;
  const baseSeat = seedSeats("en").find((s) => s.canonicalModelFamily === "gemini")!;
  const seatId = "seat-offscreen-walk";
  const snap: CampusSnapshot = {
    daemonEpoch: 1,
    schemaVersion: 1,
    tiles: [],
    objects: [],
    projects: [baseProj],
    seats: [{ ...baseSeat, seatId, projectId: baseProj.id, seatObjectId: null, autonomyMode: "living" }],
    runtimes: [
      {
        seatId,
        transport: "connected",
        binding: "bound",
        fence: { daemonEpoch: 1, connGen: 1, harnessSessionId: null },
        userPaused: false,
        activeOperation: null,
        pendingApprovals: [],
        writerLease: null,
        authState: { kind: "ok" },
        subagents: [],
        derivedAnimation: "ready_hot",
        updatedAt: "2026-12-01T00:00:00Z",
      },
    ],
    generatedAt: "2026-12-01T00:00:00Z",
  };
  const homes = new Map<string, SeatHome>([
    [seatId, { objectId: null, point: { gx: 0.5, gz: 0.5 }, placement: null }],
  ]);
  layer.sync(indexScene(snap, furniture), homes);
  // Move target 4 tiles away so character walks while projected far off-screen.
  homes.set(seatId, { objectId: null, point: { gx: 4.5, gz: 0.5 }, placement: null });
  layer.sync(indexScene(snap, furniture), homes);
  const calls = { count: 0 };
  const sampleCount = (): number => calls.count;
  for (let i = 0; i < 120; i += 1) {
    layer.update({
      dt: 1 / 30,
      reduceMotion: false,
      project: () => ({ x: -500, y: -500, depth: 0, inFront: true }),
      viewport: { width: 800, height: 600 },
      sampleLight: (_pos, out) => {
        calls.count += 1;
        return out;
      },
    });
  }
  assert(sampleCount() === 0, `off-screen grounded awake character must skip sampleLight (got ${sampleCount()})`);
  const endPos = layer.getSeatGridPoint(seatId);
  assert(endPos !== null && Math.hypot(endPos.gx - 4.5, endPos.gz - 0.5) < 0.1, "off-screen walking character must still arrive on time");
  // Re-enter viewport -> lighting & rig animation immediately resume!
  layer.update({
    dt: 1 / 30,
    reduceMotion: false,
    project: () => ({ x: 400, y: 300, depth: 0, inFront: true }),
    viewport: { width: 800, height: 600 },
    sampleLight: (_pos, out) => {
      calls.count += 1;
      return out;
    },
  });
  assert(sampleCount() === 1, "re-entering viewport must immediately resume light sampling & animation");
  layer.destroy();
}

function testGaitMeasuredMotionAndStops(manifest: RigManifest): void {
  // 1. Cadence and stride cover real screen-space movement across slow, normal and fast speeds without sliding.
  const dt = 1 / 60;
  for (const speed of [60, 165, 320]) {
    const rig = createRig(manifest, "gemini", makeStubLoader(), undefined, { idleGestures: false });
    for (let i = 0; i < 15; i += 1) {
      rig.update(baseFrame({ dt, moving: true, screenVx: speed, screenSpeed: speed }));
    }
    let prevPhase = rig.probe().walkPhase;
    let totalCycles = 0;
    let coveredPx = 0;
    for (let i = 0; i < 60; i += 1) {
      rig.update(baseFrame({ dt, moving: true, screenVx: speed, screenSpeed: speed }));
      const curPhase = rig.probe().walkPhase;
      let dp = curPhase - prevPhase;
      if (dp < -0.5) dp += 1;
      totalCycles += dp;
      coveredPx += dp * rig.gaitStridePx;
      prevPhase = curPhase;
    }
    assert(
      Math.abs(coveredPx - speed) < 1.5,
      `gait stride*cadence must cover real movement at ${speed} px/s (covered ${coveredPx.toFixed(2)} px)`,
    );
    if (speed === 60) assert(totalCycles < 1.15, `slow walk must not treadmill-spin (got ${totalCycles.toFixed(2)} Hz)`);
    if (speed === 165) assert(totalCycles > 2.5, `normal walk must exceed old 2 Hz cap (got ${totalCycles.toFixed(2)} Hz)`);
    if (speed === 320) assert(rig.probe().strideScale > 1.25, `fast walk must widen stride (got ${rig.probe().strideScale.toFixed(2)})`);
    rig.destroy();
  }

  // 2. Walk stops: s < 0.5 finishes only the remaining half-step to neutral (0.25) and holds phase;
  //    s >= 0.5 relaxes immediately with zero phantom step; brief 1-frame dips resume cleanly.
  {
    const rig = createRig(manifest, "gemini", makeStubLoader(), undefined, { idleGestures: false });
    for (let i = 0; i < 12; i += 1) rig.update(baseFrame({ dt, moving: true, screenVx: 165, screenSpeed: 165 }));
    rig.setWalkPhaseForCalibration(0.05); // s = 0.10 < 0.5
    let prev = rig.probe().walkPhase;
    let stopCycles = 0;
    for (let i = 0; i < 45; i += 1) {
      rig.update(baseFrame({ dt, moving: false, screenVx: 0, screenSpeed: 0 }));
      const cur = rig.probe().walkPhase;
      let dp = cur - prev;
      if (dp < -0.5) dp += 1;
      stopCycles += dp;
      prev = cur;
    }
    assert(
      Math.abs(rig.probe().walkPhase - 0.25) < 1e-4 && stopCycles <= 0.205,
      `stop at s<0.5 must settle at neutral 0.25 without extra steps (phase=${rig.probe().walkPhase.toFixed(4)}, delta=${stopCycles.toFixed(4)})`,
    );
    assert(rig.probe().walkWeight < 0.02, `walkWeight must decay to idle after stop (got ${rig.probe().walkWeight.toFixed(4)})`);

    for (let i = 0; i < 12; i += 1) rig.update(baseFrame({ dt, moving: true, screenVx: 165, screenSpeed: 165 }));
    rig.setWalkPhaseForCalibration(0.3); // s = 0.60 >= 0.5
    for (let i = 0; i < 45; i += 1) rig.update(baseFrame({ dt, moving: false, screenVx: 0, screenSpeed: 0 }));
    assert(
      Math.abs(rig.probe().walkPhase - 0.3) < 1e-6 && rig.probe().walkWeight < 0.02,
      `stop at s>=0.5 must not take a phantom step in place (phase=${rig.probe().walkPhase.toFixed(4)}, weight=${rig.probe().walkWeight.toFixed(4)})`,
    );

    for (let i = 0; i < 15; i += 1) rig.update(baseFrame({ dt, moving: true, screenVx: 165, screenSpeed: 165 }));
    rig.setWalkPhaseForCalibration(0.1);
    rig.update(baseFrame({ dt, moving: false, screenVx: 0, screenSpeed: 0 }));
    for (let i = 0; i < 30; i += 1) rig.update(baseFrame({ dt, moving: true, screenVx: 165, screenSpeed: 165 }));
    assert(rig.probe().walkWeight > 0.9, `brief 1-frame moving dip must resume walking seamlessly (weight=${rig.probe().walkWeight.toFixed(3)})`);
    rig.destroy();
  }

  // 3. CharacterLayer projects actual frame displacement through the fixed camera (zoom-independent, 2:1 iso ratio)
  //    and skips teleport jumps.
  const palette = resolveCampusPalette();
  const furniture = getFurnitureManifest("fantasy");
  const baseProj = seedProjects("en")[0]!;
  const baseSeat = seedSeats("en").find((s) => s.canonicalModelFamily === "gemini")!;
  const seatId = "seat-gait-test";
  const makeSnap = (): CampusSnapshot => ({
    daemonEpoch: 1,
    schemaVersion: 1,
    tiles: [],
    objects: [],
    projects: [baseProj],
    seats: [{ ...baseSeat, seatId, projectId: baseProj.id, seatObjectId: null, autonomyMode: "work_focused" }],
    runtimes: [
      {
        seatId,
        transport: "connected",
        binding: "bound",
        fence: { daemonEpoch: 1, connGen: 1, harnessSessionId: null },
        userPaused: false,
        activeOperation: null,
        pendingApprovals: [],
        writerLease: null,
        authState: { kind: "ok" },
        subagents: [],
        derivedAnimation: "ready_hot",
        updatedAt: "2026-12-01T00:00:00Z",
      },
    ],
    generatedAt: "2026-12-01T00:00:00Z",
  });

  const measureWalk = (
    start: { gx: number; gz: number },
    end: { gx: number; gz: number },
    projectScale: number,
  ): { cycles: number; coveredPx: number; endPhase: number } => {
    const layer = new CharacterLayer({
      loader: makeStubLoader(new Set()) as unknown as AssetPackLoader,
      rigs: manifest,
      proj: DEFAULT_ISO,
      palette,
      shadow: { color: 0x000000, alpha: 0.2 },
    });
    const snap = makeSnap();
    const homes = new Map<string, SeatHome>([[seatId, { objectId: null, point: start, placement: null }]]);
    layer.sync(indexScene(snap, furniture), homes);
    homes.set(seatId, { objectId: null, point: end, placement: null });
    layer.sync(indexScene(snap, furniture), homes);
    const rig = layer.getLeadRig(seatId);
    assert(rig !== null, "gait test lead rig must exist");
    const ctx = {
      dt,
      reduceMotion: false,
      project: (x: number, _y: number, z: number) => ({
        x: 400 + (x - start.gx) * projectScale,
        y: 300 + (z - start.gz) * projectScale,
        depth: 0,
        inFront: true,
      }),
      viewport: { width: 800, height: 600 },
    };
    let prevPhase = rig.probe().walkPhase;
    let cycles = 0;
    let coveredPx = 0;
    for (let i = 0; i < 40; i += 1) {
      layer.update(ctx);
      const curPhase = rig.probe().walkPhase;
      let dp = curPhase - prevPhase;
      if (dp < -0.5) dp += 1;
      if (i >= 10) {
        cycles += dp;
        coveredPx += dp * rig.gaitStridePx;
      }
      prevPhase = curPhase;
    }
    const endPhase = rig.probe().walkPhase;
    layer.destroy();
    return { cycles, coveredPx, endPhase };
  };

  const diag = 4 * Math.SQRT1_2;
  const horizZoomOut = measureWalk({ gx: 5, gz: 5 }, { gx: 5 + diag, gz: 5 - diag }, 20);
  const horizZoomIn = measureWalk({ gx: 5, gz: 5 }, { gx: 5 + diag, gz: 5 - diag }, 200);
  assert(
    Math.abs(horizZoomOut.cycles - horizZoomIn.cycles) < 1e-9 &&
      Math.abs(horizZoomOut.endPhase - horizZoomIn.endPhase) < 1e-9,
    "measured gait movement must be independent of camera zoom",
  );
  const vert = measureWalk({ gx: 5, gz: 5 }, { gx: 5 + diag, gz: 5 + diag }, 80);
  const ratio = horizZoomOut.coveredPx / Math.max(1e-6, vert.coveredPx);
  assert(
    Math.abs(ratio - 2) < 0.08,
    `fixed 2:1 iso camera must project horizontal walk at ~2x vertical walk (got ${ratio.toFixed(3)})`,
  );

  // Teleport jump (> TELEPORT_TILES) must not inject gait velocity or walk weight.
  {
    const layer = new CharacterLayer({
      loader: makeStubLoader(new Set()) as unknown as AssetPackLoader,
      rigs: manifest,
      proj: DEFAULT_ISO,
      palette,
      shadow: { color: 0x000000, alpha: 0.2 },
    });
    const snap = makeSnap();
    const homes = new Map<string, SeatHome>([[seatId, { objectId: null, point: { gx: 5, gz: 5 }, placement: null }]]);
    layer.sync(indexScene(snap, furniture), homes);
    const rig = layer.getLeadRig(seatId);
    assert(rig !== null, "teleport test lead rig must exist");
    const phaseBefore = rig.probe().walkPhase;
    homes.set(seatId, { objectId: null, point: { gx: 35, gz: 5 }, placement: null });
    layer.sync(indexScene(snap, furniture), homes);
    layer.update({
      dt,
      reduceMotion: false,
      project: () => ({ x: 400, y: 300, depth: 0, inFront: true }),
      viewport: { width: 800, height: 600 },
    });
    const posAfter = layer.getSeatGridPoint(seatId);
    assert(posAfter !== null && Math.hypot(posAfter.gx - 35, posAfter.gz - 5) < 1e-4, "teleport must move seat to destination");
    assert(
      rig.probe().walkWeight === 0 && Math.abs(rig.probe().walkPhase - phaseBefore) < 1e-9,
      `teleport jump must skip gait advance (weight=${rig.probe().walkWeight}, phase=${rig.probe().walkPhase})`,
    );
    layer.destroy();
  }
}

export function runRigAnimatorTests(): { passed: number } {
  const manifest = BUNDLED_RIGS;
  testManifestCalibrationAndPersonalities(manifest);
  testRigFamilyFallbackStability(manifest);
  testSmoothMoodPhaseContinuity(manifest);
  testClaudeBookHandAttachment(manifest);
  testDeformedMeshBoundsAndRaycast(manifest);
  testBlinkAndExpressionStateMachine(manifest);
  testChoreographyAndLighting(manifest);
  testRound4DragDeformParserAndDtSafety(manifest);
  testEyeOverlayRimIsolation(manifest);
  testClaudeBookOpenPalmHandOff(manifest);
  testHandsStayInFront(manifest);
  testRequestedEmotes(manifest);
  testOverheadMouthAndCup(manifest);
  testSplitRaisedArm(manifest);
  testSipArmHoldsTheCup(manifest);
  testOpenPalmRaiseInFront(manifest);
  testLightingCalibrationAllCombos();
  testFocusWash();
  testRimLightContinuity();
  testCharacterLayerFallbackReturnIntegration(manifest);
  testCharacterLayerDropLoungeIntegration(manifest);
  testWorkAndMiniArms(manifest);
  testWorkingHandsClearTheChin(manifest);
  testPerfSpatialHashAndOffscreenSkip(manifest);
  testGaitMeasuredMotionAndStops(manifest);
  return { passed: 25 };
}
