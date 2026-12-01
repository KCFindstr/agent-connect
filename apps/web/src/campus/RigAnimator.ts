/**
 * Hierarchical 2D cutout rig for one CrossPet (Gemini / Claude / GPT), driven by `rigs.json`,
 * standing strictly vertical in the 2.5D Guildhouse as a camera-facing sprite plane (PCR style: crisp
 * hand-drawn anime cutouts composed in real 3D, viewed through the fixed 2:1 orthographic camera).
 *
 * Bones (rig units, PoC-identical):
 *   Root(feet) → Pelvis(0, hipY + pelvisY) → Torso(0, torsoPivotY; rot; squash sx/sy)
 *     → Neck socket(neckOffset; un-squashed 1/sx, 1/sy; ±2.5px micro-bob) → backHair + head
 * Every part is a textured quad on the plane receiving the full composed bone matrix (the y-down 2D
 * affine lifted into a `Matrix4`), drawn with the 2-pass alpha pair (depth cutout + edge blend) and
 * nudged toward the camera by a micro step per manifest `zOrder` layer (whole stack < 0.03 tiles),
 * so the depth buffer keeps the interleaved draw order (e.g. backHair under the legs) without any
 * z-fighting while the character as a whole sorts by its true floor position.
 *
 * Object graph: `root` (feet, facing the camera, positioned by the owner) → `lean` (the `1 / cos 30°`
 * vertical stretch that keeps rig px 1:1 on screen) → `px` (rig px → scene units) → `body` /
 * `dragRoot` / sparkles / Zzz. `floorFx` (awaiting-approval halo) is placed on the floor by the owner.
 */
import type { DerivedAnimationState } from "@acr/shared-types";
import {
  Color,
  DoubleSide,
  Group,
  Mesh,
  MeshBasicMaterial,
  PlaneGeometry,
  RingGeometry,
  CircleGeometry,
  Sprite,
  SpriteMaterial,
  Vector3,
  type Texture,
} from "three";

import { Affine2D } from "./Affine";
import type { AssetPackLoader } from "./AssetPackLoader";
import { CELEBRATION_DURATION_S, FAR_LIMB_TINT, MENTION_HOP_DURATION_S } from "./constants";
import type { WorkStyle } from "./furnitureGeometry";
import type { CampusPalette } from "./palette";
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
import type { RigCharacterSpec, RigKinematics, RigPartSpec, RigView } from "./types";
import { artMaterial, disposeObject3D, floorMaterial, FLOOR_ORDER, setTransparentSortKey, spriteArtMaterials, TRANSPARENT_BAND } from "./world3d";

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
}

interface PartView {
  name: string;
  spec: RigPartSpec;
  /** Pass 1 (depth cutout) carrying the posed matrix. */
  mesh: Mesh<PlaneGeometry, MeshBasicMaterial>;
  /** Pass 2 (edge blend) child sharing the quad and the posed matrix. */
  edge: Mesh<PlaneGeometry, MeshBasicMaterial>;
  texture: Texture;
  leftTexture: Texture | null;
  /** Depth (rig px toward the camera) of this part's layer in `zOrder`. */
  z: number;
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

/**
 * Scene units between successive `zOrder` layers along the plane normal (resolved by the depth
 * buffer). Ten layers stay under 0.015 tiles, far below the 0.03-tile budget, so whole characters
 * sort by their floor point while their own parts never z-fight.
 */
export const RIG_LAYER_STEP_UNITS = 0.0015;
/** Landing squash length (s) after a dropped character touches down. */
const LAND_DURATION_S = 0.55;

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
  private readonly sparkles: Array<Mesh<PlaneGeometry, MeshBasicMaterial>> = [];
  private readonly haloRing: Mesh<RingGeometry, MeshBasicMaterial>;
  private readonly haloFill: Mesh<CircleGeometry, MeshBasicMaterial>;
  private readonly dragMesh: Mesh<PlaneGeometry, MeshBasicMaterial>;
  private readonly front: PartView[];
  private readonly back: PartView[];
  /** Rig px per `zOrder` layer (`RIG_LAYER_STEP_UNITS` in the `px` group's units). */
  private readonly zStep: number;
  /** Rig px in front of the topmost part for sparkles and Zzz. */
  private get fxZ(): number {
    return this.zStep * (Math.max(this.front.length, this.back.length) + 1);
  }

  private facing: 1 | -1 = 1;
  private isBack = false;
  private idleClock = Math.random() * 10;
  private workClock = Math.random() * 10;
  private walkPhase = 0.8;
  private walkWeight = 0;
  private seatWeight = 0;
  private workWeight = 0;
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
  private celebrateT = 0;
  private hopT = 0;
  private landT = 0;
  private landImpact = 0;
  private fallStretch = 0;
  private liftPx = 0;
  private sparkleTime = 0;
  private readonly hair: SecondOrderSpring;
  private readonly tail: SecondOrderSpring;
  private readonly wing: SecondOrderSpring;
  private readonly pendulum = new DragPendulum();

  private readonly mPelvis = new Affine2D();
  private readonly mTorso = new Affine2D();
  private readonly mNeck = new Affine2D();
  private readonly mPart = new Affine2D();
  /** Cached un-mirrored `body`-local AABB (rig px, y-down) across every visible posed part (zero per-frame alloc). */
  private readonly bodyLocalBounds = { minX: 0, minY: 0, maxX: 0, maxY: 0, valid: false };

  /** Head-top height above the feet (rig-scaled px, positive). */
  readonly headTopPx: number;

  constructor(
    private readonly spec: RigCharacterSpec,
    private readonly kin: RigKinematics,
    loader: AssetPackLoader,
    private readonly scale: number,
    private readonly palette: CampusPalette,
    private readonly pxPerUnit: number,
  ) {
    this.hair = new SecondOrderSpring(kin.springs.hair.freqHz, kin.springs.hair.zeta);
    this.tail = new SecondOrderSpring(kin.springs.tail.freqHz, kin.springs.tail.zeta);
    this.wing = new SecondOrderSpring(kin.springs.wing.freqHz, kin.springs.wing.zeta);
    this.zStep = RIG_LAYER_STEP_UNITS * pxPerUnit;
    this.front = this.buildView("front", loader);
    this.back = this.buildView("back", loader);

    const drag = spec.drag;
    // The lifted `drag.webp` pose draws cleanly in the dedicated held-drag band above all world sprites.
    this.dragMesh = new Mesh(
      this.geometry,
      artMaterial({ map: loader.getTexture(drag.file), transparent: true, depthTest: false, depthWrite: false, side: DoubleSide }),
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

  get facingSign(): 1 | -1 {
    return this.facing;
  }

  setFacing(facing: 1 | -1): void {
    if (facing === this.facing) return;
    this.facing = facing;
    this.applyView();
  }

  setView(isBack: boolean): void {
    if (isBack === this.isBack) return;
    this.isBack = isBack;
    this.bodyLocalBounds.valid = false;
    this.applyView();
  }

  triggerCelebration(): void {
    this.celebrateT = CELEBRATION_DURATION_S;
    this.sparkleTime = 0;
  }

  triggerHop(): void {
    this.hopT = MENTION_HOP_DURATION_S;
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

  /** Clear transient airborne stretch, landing squash, and drag swing (used on rollback/cancel). */
  resetTransientMotion(): void {
    this.fallStretch = 0;
    this.landT = 0;
    this.landImpact = 0;
    this.pendulum.reset();
  }

  /** Active posed cutout part meshes & their live texture files for ray+alpha hit testing. */
  pickableParts(): Array<{ mesh: Mesh<PlaneGeometry, MeshBasicMaterial>; file: string }> {
    const list = this.isBack ? this.back : this.front;
    const out: Array<{ mesh: Mesh<PlaneGeometry, MeshBasicMaterial>; file: string }> = [];
    for (const part of list) {
      if (!part.mesh.visible) continue;
      const wantLeft = !this.isBack && this.facing < 0 && part.leftTexture !== null && part.spec.leftFile !== null;
      out.push({ mesh: part.mesh, file: wantLeft && part.spec.leftFile ? part.spec.leftFile : part.spec.file });
    }
    return out;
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
      setTransparentSortKey(part.edge, TRANSPARENT_BAND.worldSprites, baseDepthSum + part.z * zToDepthSum, i);
    }
    for (let i = 0; i < this.back.length; i += 1) {
      const part = this.back[i]!;
      setTransparentSortKey(part.edge, TRANSPARENT_BAND.worldSprites, baseDepthSum + part.z * zToDepthSum, i);
    }
    const fxDepth = baseDepthSum + this.fxZ * zToDepthSum;
    for (const z of this.zzz) setTransparentSortKey(z, TRANSPARENT_BAND.worldSprites, fxDepth, 0);
    for (const sparkle of this.sparkles) setTransparentSortKey(sparkle, TRANSPARENT_BAND.worldSprites, fxDepth, 1);
  }

  update(input: RigFrameInput): void {
    const { dt, reduceMotion } = input;
    const motion = reduceMotion ? 0.3 : 1;
    this.idleClock += dt;
    this.workClock += dt;
    this.celebrateT = Math.max(0, this.celebrateT - dt);
    this.hopT = Math.max(0, this.hopT - dt);
    this.landT = Math.max(0, this.landT - dt);
    this.sparkleTime += dt;

    for (const key of Object.keys(this.moodWeights) as DerivedAnimationState[]) {
      this.moodWeights[key] = expSmooth(this.moodWeights[key], key === input.mood ? 1 : 0, 4, dt);
    }

    this.body.visible = !input.dragging;
    this.dragRoot.visible = input.dragging;
    if (input.dragging) {
      this.dragRoot.position.set(0, this.dragHangPx, 0);
      // 2D rotation is clockwise on a y-down screen: negate on the y-up billboard.
      this.dragPivot.rotation.z = -this.pendulum.step(dt, input.freezeSprings);
      this.liftPx = 0;
      this.drawFx(input);
      return;
    }
    this.pendulum.reset();

    this.advanceGait(input);
    this.layoutBones(input, motion);
    this.drawFx(input);
  }

  /** Inject pendulum swing while dragged (pointer horizontal velocity, px/s). */
  nudgeDrag(pointerVx: number): void {
    this.pendulum.impulse(pointerVx);
  }

  destroy(): void {
    disposeObject3D(this.root);
    disposeObject3D(this.floorFx);
  }

  // ── construction ──────────────────────────────────────────────────────────

  private buildView(view: RigView, loader: AssetPackLoader): PartView[] {
    const viewSpec = this.spec[view];
    return viewSpec.zOrder.flatMap((name, index) => {
      const spec = viewSpec.parts[name];
      if (!spec) return [];
      const texture = loader.getTexture(spec.file);
      const leftTexture =
        spec.leftFile && (this.spec.heterochromia.enabled || this.spec.heterochromia.swapHeadKeyWhenFacingLeft)
          ? loader.getTexture(spec.leftFile)
          : null;
      const color = new Color(spec.farTint ? FAR_LIMB_TINT : 0xffffff).getHex();
      const materials = spriteArtMaterials(texture, color);
      const mesh = new Mesh(this.geometry, materials.cutout);
      mesh.matrixAutoUpdate = false;
      mesh.visible = false;
      // Pass 2 rides on the posed part (identity local transform, same quad).
      const edge = new Mesh(this.geometry, materials.edge);
      edge.raycast = () => undefined;
      mesh.add(edge);
      this.body.add(mesh);
      return [{ name, spec, mesh, edge, texture, leftTexture, z: index * this.zStep }];
    });
  }

  private applyView(): void {
    this.body.scale.x = this.facing * this.scale;
    for (const part of this.front) {
      part.mesh.visible = !this.isBack;
      // Gemini heterochromia: the left-facing head art keeps rose-pink/golden irises anatomically
      // correct after the horizontal mirror.
      const wantLeft = this.facing < 0 && part.leftTexture !== null;
      const texture = wantLeft && part.leftTexture ? part.leftTexture : part.texture;
      if (part.mesh.material.map !== texture) {
        part.mesh.material.map = texture;
        part.mesh.material.needsUpdate = true;
        part.edge.material.map = texture;
        part.edge.material.needsUpdate = true;
      }
    }
    for (const part of this.back) part.mesh.visible = this.isBack;
  }

  // ── gait ──────────────────────────────────────────────────────────────────

  private advanceGait(input: RigFrameInput): void {
    const { dt } = input;
    if (input.moving && !this.isWalking) {
      this.isWalking = true;
      this.finishingStep = false;
      if (this.walkWeight < 0.15) this.walkPhase = 0.8;
    } else if (!input.moving && this.isWalking) {
      this.finishingStep = true;
    }

    const stride = 1.6 * this.spec.legLen * this.scale;
    const effSpeed = clamp(input.screenSpeed || stride / 0.64, stride / 0.78, stride / 0.5);
    const dPhase = dt * (effSpeed / Math.max(10, stride));
    if (this.isWalking || this.walkWeight > 0.01) {
      const prevS = frac(2 * this.walkPhase);
      this.walkPhase = frac(this.walkPhase + dPhase);
      const nextS = frac(2 * this.walkPhase);
      if (this.finishingStep && prevS < 0.5 && nextS >= 0.5) {
        this.isWalking = false;
        this.finishingStep = false;
      }
    }

    const blend = 1 - Math.exp(-dt / 0.07);
    const atStation = !this.isWalking && input.station !== null;
    if (input.station) {
      this.workStyle = input.station.workStyle;
      this.seatedPose = input.station.seatedPose;
    }
    this.walkWeight += ((this.isWalking ? 1 : 0) - this.walkWeight) * blend;
    this.seatWeight += ((atStation && this.seatedPose ? 1 : 0) - this.seatWeight) * blend;
    const working = atStation && input.mood === "running_turn";
    this.workWeight += ((working ? 1 : 0) - this.workWeight) * blend;

    // 120 Hz secondary springs (hair / tail / wing), PoC targets.
    const ax = (input.screenVx - this.prevScreenVx) / Math.max(1e-3, dt);
    this.prevScreenVx = input.screenVx;
    const localVx = (input.screenVx * this.facing) / this.spec.headH;
    const localAx = (ax * this.facing) / this.spec.headH;
    const { pyCurve } = this.kin.walkCurves;
    const sNow = frac(2 * this.walkPhase);
    const pyAcc = (evalCurve(sNow, pyCurve) - evalCurve(sNow - 0.04, pyCurve)) * 16 * this.walkWeight;
    const frozen = input.freezeSprings;
    this.hair.step(dt, 0.06 * localVx + 0.004 * localAx + 0.035 * pyAcc, frozen);
    this.tail.step(dt, 0.05 * localVx + 0.004 * localAx + 0.03 * pyAcc, frozen);
    this.wing.step(dt, 0.035 * localVx + 0.003 * localAx + 0.045 * pyAcc, frozen);
  }

  // ── pose ──────────────────────────────────────────────────────────────────

  private layoutBones(input: RigFrameInput, motion: number): void {
    const spec = this.spec;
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

    const period = BREATH_PERIOD[input.mood];
    const breathAmp = (1 + 0.2 * readyW + 0.25 * sleepW) * motion;
    const idleBreath = Math.sin((TAU * ic) / period);
    const pyWalk = evalCurve(s, pyCurve) * Hpx * walkW;
    const pelvisY = pyWalk + idleBreath * 1.3 * breathAmp * (1 - walkW) + 2.5 * sleepW;
    const bodySy = 1 + (evalCurve(s, squashCurve) - 1) * walkW + 0.011 * breathAmp * idleBreath * (1 - walkW);
    const bodySx = 1 / Math.sqrt(bodySy);
    const pelvisRot = 2 * DEG * Math.sin(TAU * t) * walkW;
    const celebrateW = this.celebrateT > 0 ? clamp(this.celebrateT / 0.25, 0, 1) * clamp((CELEBRATION_DURATION_S - this.celebrateT) / 0.2, 0, 1) : 0;
    const torsoRot =
      (5.5 + 1.4 * Math.sin(TAU * (s - 0.1))) * DEG * walkW +
      2 * DEG * Math.sin(wc * 4) * workW * motion +
      6 * DEG * sleepW * (1 - walkW) -
      3 * DEG * celebrateW;

    const nearLeg = evalLeg(t, spec.legLen, pyWalk, walkW, legCurveDeg);
    const farLeg = evalLeg(t + 0.5, spec.legLen, pyWalk, walkW, legCurveDeg);
    const seated = this.isBack ? this.kin.seatedAdjustments.back : this.kin.seatedAdjustments.front;
    const sitRot = seated.legRotDeg * DEG * seatW;
    const sitSy = 1 - (1 - seated.legScaleY) * seatW;
    const sitShift = seated.legShiftX * seatW;

    const idleArm = 1.6 * DEG * Math.sin(TAU * (ic / 2.6 - 0.1)) * (1 - walkW - workW * 0.8) * motion;
    let nearArmRot = evalArm(t, 1, walkW).rot + idleArm;
    let farArmRot = evalArm(t + 0.5, 0.82, walkW).rot - idleArm;
    if (workW > 0.01) {
      const osc = motion;
      switch (this.workStyle) {
        case "sketching":
          nearArmRot += (-50 * DEG + Math.sin(wc * 6.5) * 22 * DEG * osc) * workW;
          farArmRot += -15 * DEG * workW;
          break;
        case "reading": {
          const flipPhase = frac(wc / 3.2);
          const flip = flipPhase > 0.85 ? Math.sin(((flipPhase - 0.85) / 0.15) * Math.PI) * 25 * DEG * osc : 0;
          nearArmRot += (-58 * DEG + Math.sin(wc * 0.8) * 4 * DEG * osc - flip) * workW;
          farArmRot += -48 * DEG * workW;
          break;
        }
        case "writing":
          nearArmRot += (-100 * DEG + Math.sin(wc * 3) * 14 * DEG * osc) * workW;
          farArmRot += -10 * DEG * workW;
          break;
        case "typing":
          nearArmRot += (-34 * DEG + Math.sin(wc * 16) * 13 * DEG * osc) * workW;
          farArmRot += (-34 * DEG - Math.sin(wc * 16) * 13 * DEG * osc) * workW;
          break;
        case "none":
          break;
      }
    }
    if (celebrateW > 0) {
      const wave = Math.sin(this.sparkleTime * 9) * 12 * DEG * motion;
      nearArmRot = nearArmRot * (1 - celebrateW) + (-145 * DEG + wave) * celebrateW;
      farArmRot = farArmRot * (1 - celebrateW) + (-135 * DEG - wave) * celebrateW;
    }

    const headRot =
      (-3.5 - 0.8 * Math.sin(TAU * (s - 0.15)) - 0.9 * Math.sin(TAU * (t - 0.05))) * DEG * walkW +
      1.4 * DEG * Math.sin((TAU * ic) / 3.4) * (1 - walkW) * motion +
      3 * DEG * Math.sin(wc * 2.5) * workW * motion +
      (8 + 3 * Math.sin(ic * 1.1) * motion) * DEG * sleepW +
      (-2.5 + 2 * Math.sin(ic * 0.9) * motion) * DEG * readyW * (1 - walkW) +
      (this.workStyle === "reading" ? 5 * DEG * workW : 0) -
      4 * DEG * alertW;
    const headMicroBob = clamp(0.35 * (evalCurve(s - 0.06, pyCurve) - evalCurve(s, pyCurve)) * Hpx * walkW, -2.5, 2.5);

    const sway = SWAY_AMP[input.mood] * motion;
    const hairSway = this.hair.value;
    const tailWag = this.tail.value + 7 * DEG * Math.sin(TAU * (t + 0.3)) * walkW + 5 * DEG * sway * Math.sin(ic * 2.2) * (1 - walkW);
    const wingFlap =
      this.wing.value + 9 * DEG * Math.sin(TAU * (s - 0.2)) * walkW + 4 * DEG * sway * Math.sin(ic * 2.5) * (1 - walkW) + 14 * DEG * celebrateW * Math.sin(this.sparkleTime * 12);

    // Jumps / hops lift the whole body (world px).
    let lift = 0;
    if (!input.reduceMotion) {
      if (this.celebrateT > 0) {
        const p = 1 - this.celebrateT / CELEBRATION_DURATION_S;
        lift += Math.abs(Math.sin(TAU * p)) * 26 * (1 - 0.35 * p);
      }
      if (this.hopT > 0) lift += Math.sin(Math.PI * (1 - this.hopT / MENTION_HOP_DURATION_S)) * 14;
      if (alertW > 0.05 && walkW < 0.5) {
        const phase = frac(ic / 1.4);
        lift += (phase < 0.3 ? Math.sin((phase / 0.3) * Math.PI) * 6 : 0) * alertW;
      }
    }
    this.liftPx = lift;
    // Landing squash (damped wobble) and mid-air fall stretch, pivoting at the feet.
    let squash = 0;
    if (this.landT > 0 && !input.reduceMotion) {
      const p = LAND_DURATION_S - this.landT;
      squash = (0.1 + 0.16 * this.landImpact) * Math.exp(-7.5 * p) * Math.cos(17 * p);
    }
    const stretch = 0.08 * this.fallStretch;
    const sy = (1 - squash + stretch) * this.scale;
    const sx = (1 + squash * 0.6 - stretch * 0.5) * this.scale;
    this.body.scale.set(this.facing * sx, sy, 1);
    this.body.position.y = lift;

    // Bones.
    const pelvis = this.mPelvis.identity().translate(0, spec.hipY + pelvisY).rotate(pelvisRot);
    const torso = this.mTorso.copyFrom(pelvis).translate(0, spec.torsoPivotY).rotate(torsoRot).scale(bodySx, bodySy);
    const neck = this.mNeck
      .copyFrom(torso)
      .translate(spec.neckOffset.x, spec.neckOffset.y)
      .scale(1 / bodySx, 1 / bodySy)
      .translate(0, headMicroBob);

    const parts = this.isBack ? this.back : this.front;
    let minX = Infinity;
    let minY = Infinity;
    let maxX = -Infinity;
    let maxY = -Infinity;
    for (const part of parts) {
      const { name, spec: p } = part;
      const m = this.mPart;
      switch (p.parent) {
        case "pelvis":
          m.copyFrom(pelvis);
          break;
        case "torso":
          m.copyFrom(torso);
          break;
        case "neck":
          m.copyFrom(neck).rotate(headRot + (name === "backHair" ? hairSway : name === "head" && this.isBack ? hairSway * 0.45 : 0));
          break;
      }
      if (name === "legFar" || name === "legNear") {
        const leg = name === "legFar" ? farLeg : nearLeg;
        m.translate(p.offset.x + sitShift, p.offset.y + leg.liftY).rotate(leg.rot + sitRot).scale(1, leg.sy * sitSy);
      } else if (name === "armFar" || name === "armNear") {
        m.translate(p.offset.x, p.offset.y).rotate(name === "armFar" ? farArmRot : nearArmRot);
      } else if (name === "tail") {
        m.translate(p.offset.x, p.offset.y).rotate(tailWag);
      } else if (name === "wingFar" || name === "wingNear") {
        m.translate(p.offset.x, p.offset.y).rotate(name === "wingFar" ? -wingFlap * 0.8 : wingFlap);
      } else if (name === "book") {
        m.translate(p.offset.x, p.offset.y + Math.sin(ic * 2.4) * 1.2 * motion).rotate(nearArmRot * 0.2);
      } else {
        m.translate(p.offset.x, p.offset.y);
      }
      // Declared quad size (texture-size independent: fallbacks and real WebPs pose identically).
      const tw = p.width;
      const th = p.height;
      m.scale(p.scale, p.scale);
      this.writePartMatrix(part, m, tw, th);
      const visible = p.hideWhenWalkWeightGt === null || walkW <= p.hideWhenWalkWeightGt;
      part.mesh.visible = visible;
      if (!visible) continue;
      // Exact body-local AABB across all 4 rotated/scaled texture corners using the part's actual pivot.
      const lx0 = -p.pivot.x * tw;
      const lx1 = (1 - p.pivot.x) * tw;
      const ly0 = -p.pivot.y * th;
      const ly1 = (1 - p.pivot.y) * th;
      const { a, b, c, d, tx, ty } = m;
      const x00 = a * lx0 + c * ly0 + tx;
      const y00 = b * lx0 + d * ly0 + ty;
      const x10 = a * lx1 + c * ly0 + tx;
      const y10 = b * lx1 + d * ly0 + ty;
      const x01 = a * lx0 + c * ly1 + tx;
      const y01 = b * lx0 + d * ly1 + ty;
      const x11 = a * lx1 + c * ly1 + tx;
      const y11 = b * lx1 + d * ly1 + ty;
      const pMinX = Math.min(x00, x10, x01, x11);
      const pMaxX = Math.max(x00, x10, x01, x11);
      const pMinY = Math.min(y00, y10, y01, y11);
      const pMaxY = Math.max(y00, y10, y01, y11);
      if (pMinX < minX) minX = pMinX;
      if (pMaxX > maxX) maxX = pMaxX;
      if (pMinY < minY) minY = pMinY;
      if (pMaxY > maxY) maxY = pMaxY;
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
  }

  /**
   * Lift a y-down rig affine (pre-scaled to rig px) onto the y-up billboard plane: the unit quad
   * `[-½, ½]²` maps to the part's pivot-anchored `tw × th` rect, then through `m` with y flipped.
   */
  private writePartMatrix(part: PartView, m: Affine2D, tw: number, th: number): void {
    const { a, b, c, d, tx, ty } = m;
    const px = part.spec.pivot.x;
    const py = part.spec.pivot.y;
    const ox = a * tw * (0.5 - px) + c * th * (0.5 - py) + tx;
    const oy = -(b * tw * (0.5 - px) + d * th * (0.5 - py) + ty);
    part.mesh.matrix.set(a * tw, -c * th, 0, ox, -b * tw, d * th, 0, oy, 0, 0, 1, part.z, 0, 0, 0, 1);
    part.mesh.matrixWorldNeedsUpdate = true;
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

    const celebrating = this.celebrateT > 0;
    const p = celebrating ? 1 - this.celebrateT / CELEBRATION_DURATION_S : 0;
    const fade = Math.sin(Math.PI * clamp(p, 0, 1));
    const cy = this.headTopPx * 0.55 + this.liftPx;
    this.sparkles.forEach((sparkle, i) => {
      const show = celebrating && (!input.reduceMotion || i === 0);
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
    const showZzz = sleepW > 0.3 && !input.dragging && this.walkWeight < 0.3;
    this.zzz.forEach((z, i) => {
      z.visible = showZzz;
      if (!showZzz) return;
      const t = motion ? frac(this.idleClock / 2.4 + i / 3) : 0.15 + i * 0.28;
      z.position.set(14 * k + t * 16 * k, this.headTopPx - 6 + t * 32 * k, this.fxZ);
      z.material.opacity = Math.sin(t * Math.PI) * clamp((sleepW - 0.3) / 0.5, 0, 1);
      z.scale.setScalar(((13 + i * 4) / 0.8) * k);
    });
  }
}
