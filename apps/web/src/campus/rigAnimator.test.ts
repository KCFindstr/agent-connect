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
 *   hands off cleanly around the open-palm wave, the raised palm rises beside the head clear of the
 *   eyes, all 9 theme x mood grades stay luminous (never muddy / sticker-pop), and the lamp rim light
 *   stays continuous while characters walk.
 */
import type { CampusSnapshot, DerivedAnimationState } from "@acr/shared-types";
import {
  DataTexture,
  Raycaster,
  RGBAFormat,
  UnsignedByteType,
  Vector3,
  type MeshBasicMaterial,
  type WebGLProgramParametersWithUniforms,
  type WebGLRenderer,
} from "three";

import rigsJson from "../../public/assets/pack-default/rigs.json";
import type { AssetPackLoader } from "./AssetPackLoader";
import { CharacterLayer } from "./CharacterLayer";
import { createFallbackFurnitureManifest } from "./fallbackManifests";
import { DEFAULT_ISO } from "./IsoMath";
import { LightingRig } from "./LightingRig";
import { parseRigManifest } from "./manifestParsers";
import { resolveCampusPalette } from "./palette";
import { indexScene, type SeatHome } from "./sceneModel";
import { seedProjects, seedSeats } from "../services/demo/seedCampus";
import {
  CHEER_RAISE_OFFSET_DEG,
  EYE_OVERLAY_RIM_SCALE,
  OPEN_PALM_PROP_FADE_START,
  OPEN_PALM_SWAP,
  RAISE_NEAR_DEG,
  RigAnimator,
  STRETCH_RAISE_OFFSET_DEG,
  type RigAnimatorOptions,
  type RigFrameInput,
  type RigTextureSource,
} from "./RigAnimator";
import {
  BLINK_MAX_GAP_S,
  BLINK_MIN_GAP_S,
  ExpressionStateMachine,
  IdleGestureScheduler,
  TURN_DURATION_S,
  TURN_MIN_SCALE_X,
  TurnTransition,
  visitKindForAsset,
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
import { getTransparentSortKey, pxPerUnit } from "./world3d";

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
  assert(gemini !== undefined && claude !== undefined && gpt !== undefined, "all 3 CrossPets must exist");

  // Phase 0: back-view zOrder tucks tails and wings cleanly behind backTorso.
  assert(
    gemini.back.zOrder.indexOf("tail") < gemini.back.zOrder.indexOf("torso"),
    "gemini back tail must draw behind backTorso",
  );
  assert(
    gpt.back.zOrder.indexOf("tail") < gpt.back.zOrder.indexOf("torso") &&
      gpt.back.zOrder.indexOf("wingNear") < gpt.back.zOrder.indexOf("torso") &&
      gpt.back.zOrder.indexOf("wingFar") < gpt.back.zOrder.indexOf("torso"),
    "gpt back tail and wings must draw behind backTorso",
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

  // Pose 3: cheering (arm raised overhead).
  rig.triggerCelebration();
  for (let i = 0; i < 35; i += 1) rig.update(baseFrame({ dt, mood: "ready_hot" }));
  const cheer = measureSocketDistance();
  assert(cheer.err < 0.75, `book detached from hand socket while cheering: err=${cheer.err.toFixed(3)}`);
  assert(cheer.bookY < rest.bookY - 25, "book should lift high with the raised hand when cheering");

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

  // 5. Production rigs.json wires all 5 Phase 4 eye expressions + 3 arm variants for gemini/claude/gpt.
  const requiredExprs = ["blink", "sleep", "happy", "alert", "focused"] as const;
  const requiredArms = ["backArmNear", "backArmFar", "openArmNear"] as const;
  for (const id of ["gemini", "claude", "gpt"] as const) {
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
  for (let i = 0; i < 60 * 15; i += 1) {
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

  // 3. P1-4(b) & P2-1: manifestParsers strictly rejects armVariants.*.scale outside [0.05, 10] (including subnormal 5e-324),
  //    and attachToSocket never divides by parent scale even with tiny scales!
  for (const badScale of [0, -0.5, 5e-324, 0.01, 10.5, Number.NaN, Number.POSITIVE_INFINITY]) {
    const cloned = structuredClone(rigsJson) as Record<string, unknown>;
    const chars = cloned.characters as Record<string, Record<string, unknown>>;
    const variants = chars.gemini!.armVariants as Record<string, Record<string, unknown>>;
    variants.openArmNear = { ...variants.openArmNear!, scale: badScale };
    let threw = false;
    try {
      parseRigManifest(cloned);
    } catch {
      threw = true;
    }
    assert(threw, `parseRigManifest must reject armVariants.openArmNear.scale=${String(badScale)}`);
  }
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

  for (const id of ["gemini", "claude", "gpt"] as const) {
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

/** Hand-region centroids of each `openArmNear` (normalized texture px, measured by the pose-sheet tool). */
const OPEN_PALM_CENTROID: Readonly<Record<string, readonly [number, number]>> = {
  gemini: [0.744, 0.649],
  claude: [0.751, 0.577],
  gpt: [0.728, 0.451],
};

function testOpenPalmRaiseBesideHead(manifest: RigManifest): void {
  // Forward raises (negative angles) parked the forward-pointing hand inside the chibi head silhouette.
  assert(RAISE_NEAR_DEG + CHEER_RAISE_OFFSET_DEG > 90, "the default near-hand raise must sweep back and up (beside the head)");
  for (const id of ["gemini", "claude", "gpt"] as const) {
    const spec = manifest.characters[id];
    assert(spec !== undefined, `missing ${id}`);
    const raiseDeg = spec.armVariants.openArmNear?.raiseDeg ?? null;
    assert(raiseDeg !== null && raiseDeg + CHEER_RAISE_OFFSET_DEG - 12 > 90, `${id} openArmNear.raiseDeg must be calibrated to a backward raise`);
    const openFile = spec.armVariants.openArmNear?.file;
    const eyes = spec.expressions.alert?.rect;
    const palm = OPEN_PALM_CENTROID[id];
    assert(openFile !== undefined && eyes !== undefined && palm !== undefined, `${id} needs openArmNear + alert eyes`);
    for (const pose of ["approval", "celebrate"] as const) {
      const rig = createRig(manifest, id, makeStubLoader(phase4Files(spec)), undefined, { idleGestures: false });
      assert(rig.raiseNearDeg === raiseDeg, `${id} rig must use its calibrated raise angle`);
      if (pose === "celebrate") rig.triggerCelebration();
      let checked = 0;
      let liftSum = 0;
      for (let i = 0; i < 110; i += 1) {
        rig.update(baseFrame({ mood: pose === "approval" ? "awaiting_approval" : "ready_hot" }));
        const arm = rig.partPose("armNear");
        const head = rig.partPose("head");
        assert(arm !== null && head !== null, `${id} arm + head must exist`);
        if (arm.spec.file !== openFile || i < 40) continue;
        checked += 1;
        const hand = applyPosed(arm.posed, (palm[0] - arm.spec.pivot.x) * arm.spec.width, (palm[1] - arm.spec.pivot.y) * arm.spec.height);
        const hs = head.spec;
        const eyeLeft = applyPosed(head.posed, eyes.x - hs.pivot.x * hs.width, eyes.y + eyes.h / 2 - hs.pivot.y * hs.height);
        const eyeTop = applyPosed(head.posed, eyes.x + eyes.w / 2 - hs.pivot.x * hs.width, eyes.y - hs.pivot.y * hs.height);
        liftSum += arm.posed.ty - hand.y;
        assert(hand.y < arm.posed.ty + 10, `${id} ${pose}: palm never drops below shoulder level while waving (${hand.y.toFixed(1)} vs ${arm.posed.ty.toFixed(1)})`);
        assert(hand.x < eyeLeft.x - 12, `${id} ${pose}: raised palm must stay clear of the eyes (${hand.x.toFixed(1)} vs ${eyeLeft.x.toFixed(1)})`);
        assert(hand.y > eyeTop.y - 40, `${id} ${pose}: raised palm stays beside the head, not above it (hidden)`);
      }
      assert(checked > 20, `${id} ${pose}: open palm must stay raised long enough to check (${checked} frames)`);
      assert(liftSum / checked > 4, `${id} ${pose}: palm must wave above the shoulder on average (${(liftSum / checked).toFixed(1)} rig px)`);
      rig.destroy();
    }

    // P2-2: Front stretch keeps 0 deg extra raise offset so palm stays beside the head, and seated back approval
    // swaps to openArmNear lifted in front of backHead in BOTH facings (+1 and -1), restoring backArmNear on lower.
    assert(STRETCH_RAISE_OFFSET_DEG === 0, `STRETCH_RAISE_OFFSET_DEG must be 0, got ${STRETCH_RAISE_OFFSET_DEG}`);
    for (const facing of [1, -1] as const) {
      const backRig = createRig(manifest, id, makeStubLoader(phase4Files(spec)), undefined, { idleGestures: false });
      backRig.setFacing(facing);
      backRig.setView(true);
      for (let i = 0; i < 60; i += 1) {
        backRig.update(
          baseFrame({
            mood: "awaiting_approval",
            station: { seatedPose: true, workStyle: "typing" },
            reduceMotion: i === 0,
          }),
        );
      }
      const backArm = backRig.partPose("armNear");
      const backHead = backRig.partPose("head");
      assert(backArm !== null && backHead !== null, `${id} back seated approval (facing=${facing}) needs armNear & head`);
      assert(backArm.spec.file === openFile, `${id} back seated approval (facing=${facing}) must swap to openArmNear`);
      assert(
        backArm.mesh.matrix.elements[14]! > backHead.mesh.matrix.elements[14]!,
        `${id} back seated approval (facing=${facing}): raised openArmNear must draw in front of backHead hair`,
      );
      backRig.setDepthOrder(10);
      const armSort = getTransparentSortKey(backArm.mesh.children[0]!);
      const headSort = getTransparentSortKey(backHead.mesh.children[0]!);
      assert(
        armSort !== undefined && headSort !== undefined && armSort.depth > headSort.depth,
        `${id} back seated approval (facing=${facing}): edge sort key after setDepthOrder must match raised mesh depth`,
      );
      const backHand = applyPosed(
        backArm.posed,
        (palm[0] - backArm.spec.pivot.x) * backArm.spec.width,
        (palm[1] - backArm.spec.pivot.y) * backArm.spec.height,
      );
      assert(backHand.y < backArm.posed.ty + 10, `${id} back seated approval (facing=${facing}): raised palm stays above shoulder`);
      // Lowering hand restores backArmNear behind backHead!
      for (let i = 0; i < 120; i += 1) {
        backRig.update(baseFrame({ mood: "ready_hot", station: { seatedPose: true, workStyle: "typing" } }));
      }
      const loweredArm = backRig.partPose("armNear");
      const loweredHead = backRig.partPose("head");
      assert(loweredArm !== null && loweredHead !== null, `${id} lowered back arm & head must exist`);
      assert(
        loweredArm.spec.file === spec.armVariants.backArmNear?.file,
        `${id} lowering back approval arm must restore backArmNear`,
      );
      assert(
        loweredArm.mesh.matrix.elements[14]! < loweredHead.mesh.matrix.elements[14]!,
        `${id} lowered back arm must return behind backHead`,
      );
      backRig.destroy();
    }
  }

  // Round 7 P2-1: Drive Claude seated back-view raise & lower directly through `CharacterLayer.update(...)`
  // in BOTH facings (+1 via faceDir=(0,-1), -1 via faceDir=(-1,0)), asserting `getTransparentSortKey` matches
  // live mesh depth on the EXACT FIRST raised frame and EXACT FIRST lowered frame!
  {
    const claudeSpec = manifest.characters.claude!;
    const openFile = claudeSpec.armVariants.openArmNear!.file;
    const backFile = claudeSpec.armVariants.backArmNear!.file;
    const stubLoader = makeStubLoader(phase4Files(claudeSpec)) as unknown as AssetPackLoader;
    const furniture = createFallbackFurnitureManifest();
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

      // Trigger awaiting_approval and assert on the EXACT FIRST raised frame!
      layer.sync(indexScene(makeSnap(true), furniture), homes);
      let checkedFirstRaise = false;
      for (let i = 0; i < 90; i += 1) {
        layer.update(frameCtx);
        const arm = rig.partPose("armNear");
        const head = rig.partPose("head");
        assert(arm !== null && head !== null, "CharacterLayer back arm & head must exist");
        if (arm.spec.file === openFile) {
          const armZ = arm.mesh.matrix.elements[14]!;
          const headZ = head.mesh.matrix.elements[14]!;
          const armSort = getTransparentSortKey(arm.mesh.children[0]!);
          const headSort = getTransparentSortKey(head.mesh.children[0]!);
          assert(armZ > headZ, `facing=${facing} first raised frame: arm mesh Z must exceed head Z`);
          assert(
            armSort !== undefined && headSort !== undefined && armSort.depth > headSort.depth,
            `facing=${facing} first raised frame: transparent sort key lagged mesh depth (arm=${armSort?.depth}, head=${headSort?.depth})`,
          );
          checkedFirstRaise = true;
          break;
        }
      }
      assert(checkedFirstRaise, `CharacterLayer.update facing=${facing} must reach raised openArmNear swap frame`);

      // Clear approval and assert on the EXACT FIRST lowered frame!
      layer.sync(indexScene(makeSnap(false), furniture), homes);
      let checkedFirstLower = false;
      for (let i = 0; i < 150; i += 1) {
        layer.update(frameCtx);
        const arm = rig.partPose("armNear");
        const head = rig.partPose("head");
        assert(arm !== null && head !== null, "CharacterLayer lowered back arm & head must exist");
        if (arm.spec.file === backFile) {
          const armZ = arm.mesh.matrix.elements[14]!;
          const headZ = head.mesh.matrix.elements[14]!;
          const armSort = getTransparentSortKey(arm.mesh.children[0]!);
          const headSort = getTransparentSortKey(head.mesh.children[0]!);
          assert(armZ < headZ, `facing=${facing} first lowered frame: arm mesh Z must return behind head Z`);
          assert(
            armSort !== undefined && headSort !== undefined && armSort.depth < headSort.depth,
            `facing=${facing} first lowered frame: transparent sort key lagged mesh depth (arm=${armSort?.depth}, head=${headSort?.depth})`,
          );
          checkedFirstLower = true;
          break;
        }
      }
      assert(checkedFirstLower, `CharacterLayer.update facing=${facing} must reach lowered backArmNear swap frame`);
      layer.destroy();
    }
  }
}

const ALL_THEMES: readonly GuildTheme[] = ["modern", "cyberpunk", "fantasy"];
const ALL_MOODS: readonly LightingMood[] = ["morning", "afternoon", "lantern-evening"];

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
  const furniture = createFallbackFurnitureManifest();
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
  tickUntil(1800, () => at(0.5, 0.5));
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

function testRestrainedWorkAndMiniArms(manifest: RigManifest): void {
  for (const id of ["gemini", "claude", "gpt"]) {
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
          for (let frame = 0; frame < 100; frame += 1) {
            rig.update(baseFrame(mini
              ? { mood: frame < 50 ? "ready_hot" : "awaiting_approval" }
              : { mood: "running_turn", station: { seatedPose: true, workStyle: "typing" } }));
            if (!mini && frame < 20) continue;
            rig.setDepthOrder(10);
            const torso = rig.partPose("torso");
            const head = rig.partPose("head");
            const wing = rig.partPose("wingNear");
            assert(torso !== null && head !== null, `${id}: torso and head available`);
            for (const name of ["armNear", "armFar"]) {
              const arm = rig.partPose(name);
              assert(arm !== null, `${id}: ${name} available`);
              const swing = arm.ownRotation / DEG;
              assert(swing >= -29 && swing <= 41, `${id} ${name}: restrained swing (${swing}°)`);
              if (mini) assert(swing >= 15, `${id} ${name}: mini sleeve points down even during approval`);
              assert(Math.abs(arm.posed.tx - torso.posed.tx) < 28, `${id} ${name}: shoulder stays attached to torso`);
              for (const x of [0, arm.spec.width]) {
                for (const y of [0, arm.spec.height]) {
                  const point = applyPosed(arm.posed, x - arm.spec.pivot.x * arm.spec.width, y - arm.spec.pivot.y * arm.spec.height);
                  assert(Math.abs(point.x - torso.posed.tx) < 108, `${id} ${name}: sleeve stays within seated or mini bounds`);
                }
              }
              if (back && (!mini || frame < 50)) {
                const z = arm.mesh.matrix.elements[14]!;
                const sort = getTransparentSortKey(arm.mesh.children[0]!);
                for (const cover of [head, torso, wing]) {
                  if (!cover) continue;
                  const coverSort = getTransparentSortKey(cover.mesh.children[0]!);
                  assert(z < cover.mesh.matrix.elements[14]!, `${id} ${name}: back arm stays behind hair, torso and wings`);
                  assert(sort !== undefined && coverSort !== undefined && sort.depth < coverSort.depth, `${id} ${name}: transparent edges use the same depth`);
                }
              }
            }
          }
          rig.destroy();
        }
      }
    }
  }
}

export function runRigAnimatorTests(): { passed: number } {
  const manifest = parseRigManifest(rigsJson);
  testManifestCalibrationAndPersonalities(manifest);
  testSmoothMoodPhaseContinuity(manifest);
  testClaudeBookHandAttachment(manifest);
  testDeformedMeshBoundsAndRaycast(manifest);
  testBlinkAndExpressionStateMachine(manifest);
  testChoreographyAndLighting(manifest);
  testRound4DragDeformParserAndDtSafety(manifest);
  testEyeOverlayRimIsolation(manifest);
  testClaudeBookOpenPalmHandOff(manifest);
  testOpenPalmRaiseBesideHead(manifest);
  testLightingCalibrationAllCombos();
  testRimLightContinuity();
  testCharacterLayerFallbackReturnIntegration(manifest);
  testRestrainedWorkAndMiniArms(manifest);
  return { passed: 14 };
}
