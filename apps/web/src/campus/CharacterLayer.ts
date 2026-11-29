/**
 * Every on-campus character: Lead/Worker seats and their clickable mini-chibi subagents.
 * Owns locomotion (4-directional Front/Back-3/4 walking), station seating, drag pick-up, tether
 * dots, selection rings, off-screen freezing and hit-testing. Rig posing lives in `RigAnimator`.
 */
import type { DerivedAnimationState, ObjectId, SeatId, SubagentSummary } from "@acr/shared-types";
import { Container, Graphics } from "pixi.js";

import type { AssetPackLoader } from "./AssetPackLoader";
import { LEAD_WALK_SPEED_TILES, MAX_VISIBLE_SUBAGENTS, SUBAGENT_WALK_SPEED_TILES } from "./constants";
import { crewSlotPoint, type SeatPlacement } from "./furnitureGeometry";
import { depthKey, gridDeltaToScreen, gridToWorld, type IsoProjection } from "./IsoMath";
import type { CampusPalette } from "./palette";
import { RigAnimator } from "./RigAnimator";
import { resolveRigFamily, seatAnimationState, type SceneIndex, type SeatHome } from "./sceneModel";
import { expSmooth, shouldFreezeSprings } from "./SpringPhysics";
import type { CampusHitResult, GridPoint, LayerOrderMap, RigManifest, Vec2, WorldRect } from "./types";

export interface CharacterLayerDeps {
  loader: AssetPackLoader;
  rigs: RigManifest;
  proj: IsoProjection;
  palette: CampusPalette;
  layerOrder: LayerOrderMap;
  shadow: { color: number; alpha: number };
  worldStage: Container;
  shadowRoot: Container;
  /** Top-most container for the character currently being dragged. */
  dragRoot: Container;
}

type EntityKind = "lead" | "subagent" | "dock_ghost";

interface CharacterEntity {
  key: string;
  kind: EntityKind;
  seatId: SeatId;
  childId: string | null;
  family: string;
  rig: RigAnimator;
  shadow: Graphics;
  pos: GridPoint;
  target: GridPoint;
  placement: SeatPlacement | null;
  mood: DerivedAnimationState;
  speed: number;
  sitBlend: number;
  offscreen: boolean;
  dragging: boolean;
  dragWorld: Vec2;
  slot: number;
  feet: Vec2;
  /** Geometry last drawn into `shadow` (skip identical redraws, P2-01). */
  shadowKey: string;
}

interface PendingHome {
  home: SeatHome;
  /** `seatObjectId` at drop time; the override clears once the snapshot moves past it. */
  baselineObjectId: ObjectId | null;
  expiresAtS: number | null;
}

export interface CharacterAnchor {
  feet: Vec2;
  headTop: Vec2;
}

export interface SubagentAnchor extends CharacterAnchor {
  parentSeatId: SeatId;
  childId: string;
}

const DOCK_GHOST_KEY = "dock-ghost";
const ORBIT_RADIUS = 0.85;
const ORBIT_SPEED = 0.35;
const STATION_PENDING_TIMEOUT_S = 8;

function subagentMood(child: SubagentSummary): DerivedAnimationState {
  if (child.pendingApprovalCount > 0) return "awaiting_approval";
  if (child.activeTool) return "running_turn";
  return "ready_hot";
}

export class CharacterLayer {
  private readonly entities = new Map<string, CharacterEntity>();
  private readonly pending = new Map<SeatId, PendingHome>();
  private readonly overlays = new Graphics({ label: "character-floor-fx" });
  private readonly seatToObject = new Map<SeatId, ObjectId | null>();
  private selectedSeatId: SeatId | null = null;
  private selectedChildKey: string | null = null;
  private dragKey: string | null = null;
  private clock = 0;
  private anyMoved = false;
  private orbitClock = 0;

  constructor(private readonly deps: CharacterLayerDeps) {
    deps.shadowRoot.addChild(this.overlays);
  }

  /** Reconcile seats + subagents with the current snapshot. */
  sync(index: SceneIndex, homes: ReadonlyMap<SeatId, SeatHome>): void {
    const alive = new Set<string>();
    for (const seat of index.seats) {
      const seatObjectId = seat.seatObjectId ?? null;
      const pending = this.pending.get(seat.seatId);
      if (pending && pending.baselineObjectId !== seatObjectId) this.pending.delete(seat.seatId);
      this.seatToObject.set(seat.seatId, seatObjectId);
      const home = this.pending.get(seat.seatId)?.home ?? homes.get(seat.seatId);
      if (!home) continue;
      const family = resolveRigFamily(seat.canonicalModelFamily || seat.modelSlug, this.deps.rigs);
      const lead = this.ensureEntity(seat.seatId, "lead", seat.seatId, null, family, home.point);
      lead.target = home.point;
      lead.placement = home.placement;
      lead.mood = seatAnimationState(index, seat.seatId);
      alive.add(lead.key);

      const children = index.runtimesBySeat.get(seat.seatId)?.subagents ?? [];
      // Mini-chibis gather on the camera side of the station (in front of NW / NE desks too).
      const crewOrigin = home.placement?.crewOrigin ?? home.point;
      children.slice(0, MAX_VISIBLE_SUBAGENTS).forEach((child, slot) => {
        const key = `${seat.seatId}/${child.childId}`;
        const mini = this.ensureEntity(key, "subagent", seat.seatId, child.childId, family, crewSlotPoint(crewOrigin, slot));
        mini.slot = slot;
        mini.mood = subagentMood(child);
        alive.add(key);
      });
    }
    for (const key of [...this.entities.keys()]) {
      if (!alive.has(key) && key !== DOCK_GHOST_KEY) this.removeEntity(key);
    }
    for (const seatId of [...this.pending.keys()]) {
      if (!index.seatsById.has(seatId)) this.pending.delete(seatId);
    }
  }

  setSelection(seatId: SeatId | null, subagent: { parentSeatId: SeatId; childId: string } | null): void {
    this.selectedSeatId = seatId;
    this.selectedChildKey = subagent ? `${subagent.parentSeatId}/${subagent.childId}` : null;
  }

  /** Locally keep a dropped character in place until the snapshot acknowledges the move. */
  setPendingHome(seatId: SeatId, home: SeatHome, kind: "station" | "floor"): void {
    this.pending.set(seatId, {
      home,
      baselineObjectId: this.seatToObject.get(seatId) ?? null,
      expiresAtS: kind === "station" ? this.clock + STATION_PENDING_TIMEOUT_S : null,
    });
    const entity = this.entities.get(seatId);
    if (entity) {
      entity.target = home.point;
      entity.placement = home.placement;
    }
  }

  triggerCelebration(seatId: SeatId): void {
    this.entities.get(seatId)?.rig.triggerCelebration();
  }

  triggerHop(seatId: SeatId): void {
    this.entities.get(seatId)?.rig.triggerHop();
  }

  // ── drag ──────────────────────────────────────────────────────────────────

  beginSeatDrag(seatId: SeatId, world: Vec2): boolean {
    const entity = this.entities.get(seatId);
    if (!entity) return false;
    this.startDrag(entity, world);
    return true;
  }

  beginDockDrag(modelFamily: string, world: Vec2): void {
    this.removeEntity(DOCK_GHOST_KEY);
    const family = resolveRigFamily(modelFamily, this.deps.rigs);
    const ghost = this.ensureEntity(DOCK_GHOST_KEY, "dock_ghost", "", null, family, { gx: 0, gz: 0 });
    this.startDrag(ghost, world);
  }

  moveDrag(world: Vec2, pointerVx: number): void {
    const entity = this.dragKey ? this.entities.get(this.dragKey) : undefined;
    if (!entity) return;
    entity.dragWorld = world;
    entity.rig.nudgeDrag(pointerVx);
  }

  /** Ends the drag; returns the dragged seat id (null for a dock ghost). */
  endDrag(): SeatId | null {
    const entity = this.dragKey ? this.entities.get(this.dragKey) : undefined;
    this.dragKey = null;
    if (!entity) return null;
    if (entity.kind === "dock_ghost") {
      this.removeEntity(entity.key);
      return null;
    }
    entity.dragging = false;
    this.deps.worldStage.addChild(entity.rig.root);
    return entity.seatId;
  }

  get isDragging(): boolean {
    return this.dragKey !== null;
  }

  get draggedSeatId(): SeatId | null {
    const entity = this.dragKey ? this.entities.get(this.dragKey) : undefined;
    return entity && entity.kind === "lead" ? entity.seatId : null;
  }

  // ── queries ───────────────────────────────────────────────────────────────

  getSeatAnchor(seatId: SeatId): CharacterAnchor | null {
    const entity = this.entities.get(seatId);
    return entity ? this.anchorOf(entity) : null;
  }

  getSeatGridPoint(seatId: SeatId): GridPoint | null {
    return this.entities.get(seatId)?.pos ?? null;
  }

  /** Allocation-free per-frame lookup of one subagent's anchor (`null` when it is not on stage). */
  getSubagentAnchor(seatId: SeatId, childId: string): CharacterAnchor | null {
    const entity = this.entities.get(`${seatId}/${childId}`);
    return entity && entity.kind === "subagent" ? this.anchorOf(entity) : null;
  }

  subagentAnchors(): SubagentAnchor[] {
    const out: SubagentAnchor[] = [];
    for (const entity of this.entities.values()) {
      if (entity.kind !== "subagent" || entity.childId === null) continue;
      out.push({ ...this.anchorOf(entity), parentSeatId: entity.seatId, childId: entity.childId });
    }
    return out;
  }

  /** Mini-chibis first (they are small and sit on top), then leads; topmost depth wins. */
  hitTest(wx: number, wy: number): CampusHitResult | null {
    let best: { entity: CharacterEntity; depth: number } | null = null;
    for (const entity of this.entities.values()) {
      if (entity.dragging || entity.kind === "dock_ghost") continue;
      const { feet, headTop } = this.anchorOf(entity);
      const halfW = Math.max(14, (feet.y - headTop.y) * 0.3);
      if (wx < feet.x - halfW || wx > feet.x + halfW || wy < headTop.y || wy > feet.y + 6) continue;
      const depth = entity.rig.root.zIndex + (entity.kind === "subagent" ? 1e15 : 0);
      if (!best || depth > best.depth) best = { entity, depth };
    }
    if (!best) return null;
    const { entity } = best;
    return entity.kind === "subagent" && entity.childId
      ? { kind: "subagent", parentSeatId: entity.seatId, childId: entity.childId }
      : { kind: "seat", seatId: entity.seatId };
  }

  /** True when the world-space AABB `[minX, maxX] x [minY, maxY]` intersects any visible posed character rig. */
  intersectsWorldRect(minX: number, minY: number, maxX: number, maxY: number): boolean {
    for (const entity of this.entities.values()) {
      if (entity.dragging || entity.kind === "dock_ghost") continue;
      if (entity.rig.intersectsWorldRect(minX, minY, maxX, maxY)) return true;
    }
    return false;
  }

  // ── frame ─────────────────────────────────────────────────────────────────

  /** True when any character changed grid position during the last `update` (minimap dirtiness). */
  get movedLastFrame(): boolean {
    return this.anyMoved;
  }

  update(dt: number, ctx: { reduceMotion: boolean; viewWorld: WorldRect }): void {
    this.anyMoved = false;
    this.clock += dt;
    if (!ctx.reduceMotion) this.orbitClock += dt;
    for (const [seatId, pending] of this.pending) {
      if (pending.expiresAtS !== null && this.clock > pending.expiresAtS) this.pending.delete(seatId);
    }
    for (const entity of this.entities.values()) {
      if (entity.kind === "subagent") this.updateMiniTarget(entity, ctx.reduceMotion);
      this.updateEntity(entity, dt, ctx);
    }
    this.drawFloorFx(ctx.reduceMotion);
  }

  rebuildGraphics(): void {
    this.overlays.clear();
    // Force every contact shadow to redraw on the restored context.
    for (const entity of this.entities.values()) entity.shadowKey = "";
  }

  destroy(): void {
    for (const key of [...this.entities.keys()]) this.removeEntity(key);
    this.overlays.destroy();
  }

  // ── internals ─────────────────────────────────────────────────────────────

  private ensureEntity(
    key: string,
    kind: EntityKind,
    seatId: SeatId,
    childId: string | null,
    family: string,
    spawn: GridPoint,
  ): CharacterEntity {
    const existing = this.entities.get(key);
    if (existing && existing.family === family) return existing;
    if (existing) this.removeEntity(key);
    const { rigs, loader, palette } = this.deps;
    const spec = rigs.characters[family] ?? Object.values(rigs.characters)[0];
    if (!spec) throw new Error("rigs manifest has no characters");
    const scale = kind === "subagent" ? rigs.kinematics.scales.subagent : rigs.kinematics.scales.lead;
    const rig = new RigAnimator(spec, rigs.kinematics, loader, scale, palette);
    const shadow = new Graphics({ label: `char-shadow:${key}` });
    this.deps.shadowRoot.addChild(shadow);
    this.deps.worldStage.addChild(rig.root);
    const entity: CharacterEntity = {
      key,
      kind,
      seatId,
      childId,
      family,
      rig,
      shadow,
      pos: { ...spawn },
      target: { ...spawn },
      placement: null,
      mood: "ready_hot",
      speed: kind === "subagent" ? SUBAGENT_WALK_SPEED_TILES : LEAD_WALK_SPEED_TILES,
      sitBlend: 0,
      shadowKey: "",
      offscreen: false,
      dragging: false,
      dragWorld: { x: 0, y: 0 },
      slot: 0,
      feet: gridToWorld(spawn.gx, spawn.gz, 0, this.deps.proj),
    };
    this.entities.set(key, entity);
    return entity;
  }

  private removeEntity(key: string): void {
    const entity = this.entities.get(key);
    if (!entity) return;
    if (this.dragKey === key) this.dragKey = null;
    entity.rig.destroy();
    entity.shadow.destroy();
    this.entities.delete(key);
  }

  private startDrag(entity: CharacterEntity, world: Vec2): void {
    this.dragKey = entity.key;
    entity.dragging = true;
    entity.dragWorld = world;
    this.deps.dragRoot.addChild(entity.rig.root);
  }

  private anchorOf(entity: CharacterEntity): CharacterAnchor {
    const feet = entity.dragging ? entity.dragWorld : entity.feet;
    const head = entity.dragging
      ? feet.y + entity.rig.rigScale * -230
      : feet.y - entity.rig.headTopPx - entity.rig.lift;
    return { feet, headTop: { x: feet.x, y: head } };
  }

  private updateMiniTarget(entity: CharacterEntity, reduceMotion: boolean): void {
    const parent = this.entities.get(entity.seatId);
    if (!parent) return;
    const parentSeated = parent.placement !== null && !parent.dragging;
    if (parentSeated || reduceMotion) {
      entity.target = crewSlotPoint(parent.placement?.crewOrigin ?? parent.target, entity.slot);
    } else {
      const angle = this.orbitClock * ORBIT_SPEED + (entity.slot * Math.PI * 2) / MAX_VISIBLE_SUBAGENTS;
      entity.target = {
        gx: parent.pos.gx + Math.cos(angle) * ORBIT_RADIUS,
        gz: parent.pos.gz + Math.sin(angle) * ORBIT_RADIUS,
      };
    }
  }

  private updateEntity(entity: CharacterEntity, dt: number, ctx: { reduceMotion: boolean; viewWorld: WorldRect }): void {
    const { proj, layerOrder } = this.deps;
    const rig = entity.rig;

    if (entity.dragging) {
      rig.root.position.set(entity.dragWorld.x, entity.dragWorld.y);
      entity.shadow.clear();
      entity.shadowKey = "";
      rig.update({
        dt,
        moving: false,
        screenVx: 0,
        screenSpeed: 0,
        station: null,
        mood: entity.mood,
        dragging: true,
        reduceMotion: ctx.reduceMotion,
        freezeSprings: ctx.reduceMotion,
      });
      return;
    }

    let moving = false;
    let screenVx = 0;
    let screenSpeed = 0;
    const dgx = entity.target.gx - entity.pos.gx;
    const dgz = entity.target.gz - entity.pos.gz;
    const dist = Math.hypot(dgx, dgz);
    if (ctx.reduceMotion || dist > 6) {
      if (dist > 1e-4) this.anyMoved = true;
      entity.pos = { ...entity.target };
    } else if (dist > 0.06) {
      const step = Math.min(dist, entity.speed * dt);
      const nx = dgx / dist;
      const nz = dgz / dist;
      entity.pos = { gx: entity.pos.gx + nx * step, gz: entity.pos.gz + nz * step };
      const sd = gridDeltaToScreen(nx, nz, proj);
      screenVx = sd.x * entity.speed;
      screenSpeed = Math.hypot(sd.x, sd.y) * entity.speed;
      if (Math.abs(sd.x) > 1.5) rig.setFacing(sd.x > 0 ? 1 : -1);
      if (Math.abs(sd.y) > 3) rig.setView(sd.y < 0);
      moving = true;
    } else {
      entity.pos = { ...entity.target };
    }

    if (moving) this.anyMoved = true;
    const arrived = !moving && dist <= 0.06;
    const atStation = arrived && entity.placement !== null && entity.kind === "lead";
    if (atStation && entity.placement) {
      rig.setView(entity.placement.isBack);
      rig.setFacing(entity.placement.facing);
    } else if (arrived && !ctx.reduceMotion) {
      rig.setView(false);
    }
    entity.sitBlend = expSmooth(entity.sitBlend, atStation ? 1 : 0, 10, dt);

    const base = gridToWorld(entity.pos.gx, entity.pos.gz, 0, proj);
    const sit = entity.placement?.sitOffsetPx ?? { x: 0, y: 0 };
    entity.feet = { x: base.x + sit.x * entity.sitBlend, y: base.y + sit.y * entity.sitBlend };
    rig.root.position.set(Math.round(entity.feet.x), Math.round(entity.feet.y));
    rig.root.zIndex = depthKey(entity.pos.gx, entity.pos.gz, layerOrder.character, entity.kind === "subagent" ? 0.25 : 0);

    const v = ctx.viewWorld;
    const margin = 160;
    entity.offscreen =
      entity.feet.x < v.x - margin ||
      entity.feet.x > v.x + v.width + margin ||
      entity.feet.y < v.y - margin ||
      entity.feet.y - rig.headTopPx > v.y + v.height + margin;
    const frozenOffscreen = entity.offscreen && entity.mood === "idle_sleeping" && !moving;
    if (!frozenOffscreen) {
      rig.update({
        dt,
        moving,
        screenVx,
        screenSpeed,
        station: atStation && entity.placement ? { seatedPose: entity.placement.seatedPose, workStyle: entity.placement.workStyle } : null,
        mood: entity.mood,
        dragging: false,
        reduceMotion: ctx.reduceMotion,
        freezeSprings: shouldFreezeSprings({ reduceMotion: ctx.reduceMotion, offscreen: entity.offscreen, state: entity.mood }),
      });
    }
    // A frozen, sleeping, off-screen character keeps its last contact shadow (P2-01).
    if (!frozenOffscreen || entity.shadowKey === "") this.drawShadow(entity, base);
  }

  private drawShadow(entity: CharacterEntity, base: Vec2): void {
    const { shadow } = this.deps;
    const k = entity.rig.rigScale;
    const shrink = 1 - 0.5 * Math.min(1, entity.rig.lift / 40);
    const x = Math.round(entity.feet.x);
    const y = Math.round(base.y + 2);
    const rx = 46 * k * shrink;
    const ry = 14 * k * shrink;
    const key = `${x}|${y}|${rx.toFixed(2)}|${ry.toFixed(2)}`;
    if (key === entity.shadowKey) return;
    entity.shadowKey = key;
    entity.shadow.clear();
    entity.shadow.ellipse(x, y, rx, ry).fill({ color: shadow.color, alpha: shadow.alpha * 1.2 });
  }

  private drawFloorFx(reduceMotion: boolean): void {
    const { palette } = this.deps;
    const g = this.overlays;
    g.clear();
    const pulse = reduceMotion ? 0.8 : 0.65 + 0.35 * Math.sin(this.clock * 3.6);
    for (const entity of this.entities.values()) {
      if (entity.dragging) continue;
      const selected =
        (entity.kind === "lead" && entity.seatId === this.selectedSeatId) || entity.key === this.selectedChildKey;
      if (selected) {
        const k = entity.rig.rigScale / 0.49;
        g.ellipse(entity.feet.x, entity.feet.y + 2, 40 * k, 15 * k).stroke({ width: 3, color: palette.goldHi, alpha: pulse });
        g.ellipse(entity.feet.x, entity.feet.y + 2, 31 * k, 11 * k).fill({ color: palette.goldHi, alpha: 0.16 * pulse });
      }
      if (entity.kind !== "subagent") continue;
      const parent = this.entities.get(entity.seatId);
      if (!parent || parent.dragging) continue;
      for (let i = 1; i <= 3; i += 1) {
        const t = i / 4;
        g.circle(
          parent.feet.x + (entity.feet.x - parent.feet.x) * t,
          parent.feet.y + (entity.feet.y - parent.feet.y) * t,
          2.2,
        ).fill({ color: palette.goldHi, alpha: 0.6 });
      }
    }
  }
}
