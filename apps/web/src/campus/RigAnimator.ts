/**
 * Hierarchical 2D cutout rig for one CrossPet (Gemini / Claude / GPT), driven by `rigs.json`.
 *
 * Bones (rig units, PoC-identical):
 *   Root(feet) → Pelvis(0, hipY + pelvisY) → Torso(0, torsoPivotY; rot; squash sx/sy)
 *     → Neck socket(neckOffset; un-squashed 1/sx, 1/sy; ±2.5px micro-bob) → backHair + head
 * Every part is a flat child of `body` in the manifest `zOrder`, and receives the full composed
 * bone matrix (`Container.setFromMatrix`). This keeps the hierarchy exact (zero neck gap) while
 * honouring the interleaved draw order (e.g. backHair under the legs, head over the torso).
 */
import type { DerivedAnimationState } from "@acr/shared-types";
import { Container, Graphics, Matrix, Sprite, Text, type Texture } from "pixi.js";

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
  sprite: Sprite;
  texture: Texture;
  leftTexture: Texture | null;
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

const ZZZ_FONT = "Nunito, 'M PLUS Rounded 1c', 'Noto Sans SC', system-ui, sans-serif";

export class RigAnimator {
  /** Feet anchor, positioned in world space by the owner. */
  readonly root = new Container({ label: "rig" });
  private readonly body = new Container({ label: "rig-body" });
  private readonly dragRoot = new Container({ label: "rig-drag" });
  private readonly fx = new Graphics({ label: "rig-fx" });
  private readonly zzz: Text[] = [];
  private readonly dragSprite: Sprite;
  private readonly front: PartView[];
  private readonly back: PartView[];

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
  private readonly pixiMatrix = new Matrix();
  /** Cached un-mirrored `body`-local AABB across every visible posed rig part (zero per-frame alloc). */
  private readonly bodyLocalBounds = { minX: 0, minY: 0, maxX: 0, maxY: 0, valid: false };

  /** Head-top height above the feet (world px, positive). */
  readonly headTopPx: number;

  constructor(
    private readonly spec: RigCharacterSpec,
    private readonly kin: RigKinematics,
    loader: AssetPackLoader,
    private readonly scale: number,
    private readonly palette: CampusPalette,
  ) {
    this.hair = new SecondOrderSpring(kin.springs.hair.freqHz, kin.springs.hair.zeta);
    this.tail = new SecondOrderSpring(kin.springs.tail.freqHz, kin.springs.tail.zeta);
    this.wing = new SecondOrderSpring(kin.springs.wing.freqHz, kin.springs.wing.zeta);
    this.front = this.buildView("front", loader);
    this.back = this.buildView("back", loader);

    const dragTexture = loader.getTexture(spec.drag.file);
    this.dragSprite = new Sprite(dragTexture);
    this.dragSprite.anchor.set(spec.drag.pivot.x, spec.drag.pivot.y);
    this.dragSprite.scale.set(spec.drag.scale * (spec.drag.width / Math.max(1, dragTexture.width)));
    this.dragRoot.addChild(this.dragSprite);
    this.dragRoot.scale.set(scale);
    this.dragRoot.visible = false;

    for (let i = 0; i < 3; i += 1) {
      const z = new Text({
        text: "z",
        style: {
          fontFamily: ZZZ_FONT,
          fontSize: 13 + i * 4,
          fontWeight: "800",
          fill: palette.lavender,
          stroke: { color: palette.parchmentElevated, width: 3 },
        },
      });
      z.anchor.set(0.5);
      z.visible = false;
      this.zzz.push(z);
    }

    this.root.addChild(this.fx, this.body, this.dragRoot, ...this.zzz);
    this.body.scale.set(scale);
    const head = spec.front.parts.head;
    const neckY = spec.hipY + spec.torsoPivotY + spec.neckOffset.y;
    const headTop = head ? neckY + head.offset.y - head.pivot.y * head.height * head.scale : neckY - spec.headH;
    this.headTopPx = -headTop * scale;
    this.applyView();
  }

  get rigScale(): number {
    return this.scale;
  }

  /** Vertical lift of the body (jumps/hops) in world px; shrinks the contact shadow. */
  get lift(): number {
    return this.liftPx;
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

  update(input: RigFrameInput): void {
    const { dt, reduceMotion } = input;
    const motion = reduceMotion ? 0.3 : 1;
    this.idleClock += dt;
    this.workClock += dt;
    this.celebrateT = Math.max(0, this.celebrateT - dt);
    this.hopT = Math.max(0, this.hopT - dt);
    this.sparkleTime += dt;

    for (const key of Object.keys(this.moodWeights) as DerivedAnimationState[]) {
      this.moodWeights[key] = expSmooth(this.moodWeights[key], key === input.mood ? 1 : 0, 4, dt);
    }

    this.body.visible = !input.dragging;
    this.dragRoot.visible = input.dragging;
    if (input.dragging) {
      this.dragRoot.position.set(0, this.spec.drag.offsetY * this.scale);
      this.dragSprite.rotation = this.pendulum.step(dt, input.freezeSprings);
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
    this.root.destroy({ children: true });
  }

  // ── construction ──────────────────────────────────────────────────────────

  private buildView(view: RigView, loader: AssetPackLoader): PartView[] {
    const viewSpec = this.spec[view];
    return viewSpec.zOrder.flatMap((name) => {
      const spec = viewSpec.parts[name];
      if (!spec) return [];
      const texture = loader.getTexture(spec.file);
      const leftTexture =
        spec.leftFile && (this.spec.heterochromia.enabled || this.spec.heterochromia.swapHeadKeyWhenFacingLeft)
          ? loader.getTexture(spec.leftFile)
          : null;
      const sprite = new Sprite(texture);
      sprite.anchor.set(spec.pivot.x, spec.pivot.y);
      if (spec.farTint) sprite.tint = FAR_LIMB_TINT;
      sprite.visible = false;
      this.body.addChild(sprite);
      return [{ name, spec, sprite, texture, leftTexture }];
    });
  }

  private applyView(): void {
    this.body.scale.x = this.facing * this.scale;
    for (const part of this.front) {
      part.sprite.visible = !this.isBack;
      // Gemini heterochromia: the left-facing head art keeps rose-pink/golden irises anatomically
      // correct after the horizontal mirror.
      const wantLeft = this.facing < 0 && part.leftTexture !== null;
      const texture = wantLeft && part.leftTexture ? part.leftTexture : part.texture;
      if (part.sprite.texture !== texture) part.sprite.texture = texture;
    }
    for (const part of this.back) part.sprite.visible = this.isBack;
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
    this.body.y = -lift;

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
      const texture = part.sprite.texture;
      const tw = Math.max(1, texture.width);
      const th = Math.max(1, texture.height);
      m.scale(p.scale * (p.width / tw), p.scale * (p.height / th));
      part.sprite.setFromMatrix(m.writeTo(this.pixiMatrix));
      const visible = p.hideWhenWalkWeightGt === null || walkW <= p.hideWhenWalkWeightGt;
      part.sprite.visible = visible;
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

  /** Exact world-space AABB test against every visible posed rig part (honoring mirror, lift, and root snap). */
  intersectsWorldRect(minX: number, minY: number, maxX: number, maxY: number): boolean {
    const ox = this.root.x;
    const oy = this.root.y + this.body.y;
    if (!this.bodyLocalBounds.valid) {
      const halfW = Math.max(18, this.headTopPx * 0.55);
      return maxX >= ox - halfW && minX <= ox + halfW && maxY >= oy - this.headTopPx && minY <= this.root.y + 6;
    }
    const sx = this.facing * this.scale;
    const sy = this.scale;
    const b = this.bodyLocalBounds;
    const x0 = ox + Math.min(b.minX * sx, b.maxX * sx);
    const x1 = ox + Math.max(b.minX * sx, b.maxX * sx);
    const y0 = oy + b.minY * sy;
    const y1 = oy + b.maxY * sy;
    return maxX >= x0 && minX <= x1 && maxY >= y0 && minY <= y1;
  }

  // ── state FX (halo, sparkles, Zzz) ────────────────────────────────────────

  private drawFx(input: RigFrameInput): void {
    const { palette } = this;
    const g = this.fx;
    const mw = this.moodWeights;
    const motion = input.reduceMotion ? 0 : 1;
    const k = this.scale / 0.49;
    g.clear();

    const alertW = mw.awaiting_approval;
    if (alertW > 0.02 && !input.dragging) {
      const pulse = motion ? 0.6 + 0.4 * Math.sin(this.idleClock * 4.5) : 0.8;
      g.ellipse(0, 2, 34 * k * (0.92 + 0.12 * pulse), 13 * k * (0.92 + 0.12 * pulse)).stroke({
        width: 3,
        color: palette.rose,
        alpha: 0.85 * alertW * pulse,
      });
      g.ellipse(0, 2, 26 * k, 9.5 * k).fill({ color: palette.amberHi, alpha: 0.22 * alertW * pulse });
    }

    if (this.celebrateT > 0) {
      const p = 1 - this.celebrateT / CELEBRATION_DURATION_S;
      const fade = Math.sin(Math.PI * clamp(p, 0, 1));
      const cy = -this.headTopPx * 0.55 - this.liftPx;
      if (input.reduceMotion) {
        g.circle(0, cy, this.headTopPx * 0.62).fill({ color: palette.goldHi, alpha: 0.22 * fade });
      } else {
        const radius = this.headTopPx * (0.5 + 0.25 * p);
        for (let i = 0; i < 8; i += 1) {
          const a = (i * TAU) / 8 + this.sparkleTime * 2.2;
          const x = Math.cos(a) * radius;
          const y = cy + Math.sin(a) * radius * 0.6;
          const size = (5 + 2 * Math.sin(this.sparkleTime * 10 + i)) * k;
          g.star(x, y, 4, size, size * 0.42, this.sparkleTime * 3).fill({
            color: i % 2 === 0 ? palette.goldHi : palette.rose,
            alpha: fade,
          });
        }
      }
    }

    const sleepW = mw.idle_sleeping;
    const showZzz = sleepW > 0.3 && !input.dragging && this.walkWeight < 0.3;
    this.zzz.forEach((z, i) => {
      z.visible = showZzz;
      if (!showZzz) return;
      const p = motion ? frac(this.idleClock / 2.4 + i / 3) : 0.15 + i * 0.28;
      z.position.set(14 * k + p * 16 * k, -this.headTopPx + 6 - p * 32 * k);
      z.alpha = Math.sin(p * Math.PI) * clamp((sleepW - 0.3) / 0.5, 0, 1);
      z.scale.set(k);
    });
  }
}
