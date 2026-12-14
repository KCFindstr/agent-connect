// Puppeteer the campus characters through the engine's own CharacterLayer: walk paths, drops from
// the air, facing, station poses and moods. Everything is drawn by the real RigAnimator.
import type { DerivedAnimationState, SeatId } from "@acr/shared-types";
import type { RigEmote } from "../../../../apps/web/src/campus/RigChoreography";
import { app } from "./app";

export interface GridPoint {
  gx: number;
  gz: number;
}

interface Placement {
  faceDir: GridPoint;
  sitOffsetPx: { x: number; y: number };
  seatedPose: boolean;
  workStyle: string;
  crewOrigin?: GridPoint;
}

interface Entity {
  key: string;
  kind: "lead" | "subagent" | string;
  seatId: SeatId;
  pos: GridPoint;
  target: GridPoint;
  placement: Placement | null;
  mood: DerivedAnimationState;
  speed: number;
  air: { height: number; velocity: number; startHeight: number; from: GridPoint } | null;
  settleT: number;
  idleFaceDir: GridPoint | null;
  idleVisitAssetId: string | null;
  waypoints: GridPoint[];
  transition: { phase: "entering" | "steady" | "exiting"; elapsedS: number } | null;
  feet: { x: number; y: number; z: number };
  rig: { root: { visible: boolean }; playEmote(e: RigEmote): void; triggerCelebration(): void; triggerHop(): void };
  shadow: { visible: boolean };
}

interface Layer {
  entities: Map<string, Entity>;
  homes: Map<SeatId, { point: GridPoint; placement: Placement | null }>;
  spawnPuff(point: GridPoint, scale: number): void;
  idleWorld: { walkable: Set<string>; blocked: Set<string> };
  talkFor(seatId: SeatId, seconds: number): void;
}

interface EngineInternals {
  layers: { characters: Layer } | null;
  markRenderDirty(force: boolean): void;
  camera: { focusGridPoint(gx: number, gz: number, inset: number): void };
}

export function internals(): EngineInternals {
  return app.engine as unknown as EngineInternals;
}

export function layer(): Layer {
  const layers = internals().layers;
  if (!layers) throw new Error("campus layers not built");
  return layers.characters;
}

export function lead(seatId: SeatId): Entity {
  const e = layer().entities.get(seatId);
  if (!e) throw new Error(`no lead for ${seatId}`);
  return e;
}

/** Place a character instantly, standing, facing `face`. */
export function place(seatId: SeatId, at: GridPoint, face?: GridPoint): void {
  const e = lead(seatId);
  e.pos = { ...at };
  e.target = { ...at };
  e.waypoints = [];
  e.placement = null;
  e.idleVisitAssetId = null;
  e.idleFaceDir = face ?? null;
  internals().markRenderDirty(true);
}

/** Walk through `points` (grid coords) at `speed` tiles/s; face `face` on arrival. */
export function walk(seatId: SeatId, points: GridPoint[], opts: { speed?: number; face?: GridPoint; placement?: Placement | null } = {}): void {
  const e = lead(seatId);
  e.waypoints = points.map((p) => ({ ...p }));
  e.speed = opts.speed ?? 1.7;
  e.placement = opts.placement ?? null;
  e.idleFaceDir = opts.face ?? null;
  e.idleVisitAssetId = null;
  internals().markRenderDirty(true);
}

/** Drop in from `height` scene units above `at`, with the landing puff. */
export function drop(seatId: SeatId, at: GridPoint, height = 3.2, face?: GridPoint): void {
  const e = lead(seatId);
  e.pos = { ...at };
  e.target = { ...at };
  e.waypoints = [];
  e.placement = null;
  e.idleFaceDir = face ?? null;
  e.air = { height, velocity: 0, startHeight: height, from: { ...at } };
  e.rig.root.visible = true;
  e.shadow.visible = true;
  internals().markRenderDirty(true);
}

/** Park a character far outside the room (the layer's own culling then hides her). */
export function stash(seatId: SeatId): void {
  const e = lead(seatId);
  e.pos = { gx: -40, gz: -40 };
  e.target = { gx: -40, gz: -40 };
  e.waypoints = [];
  e.placement = null;
  e.air = null;
  internals().markRenderDirty(true);
}

/** Turn in place. */
export function face(seatId: SeatId, dir: GridPoint): void {
  const e = lead(seatId);
  e.idleFaceDir = { ...dir };
  internals().markRenderDirty(true);
}

export function hide(seatId: SeatId, hidden: boolean): void {
  const e = lead(seatId);
  e.rig.root.visible = !hidden;
  e.shadow.visible = !hidden;
}

export function mood(seatId: SeatId, value: DerivedAnimationState): void {
  lead(seatId).mood = value;
}

export function emote(seatId: SeatId, value: RigEmote): void {
  if (value === "cheer") lead(seatId).rig.triggerCelebration();
  else lead(seatId).rig.playEmote(value);
  internals().markRenderDirty(true);
}

export function hop(seatId: SeatId): void {
  lead(seatId).rig.triggerHop();
}

/** Spoken line: the app's own speech bubble and head bob. */
export function say(seatId: SeatId, text: string, emotion: string | null = null): void {
  app.presence.getState().speak(seatId, text, emotion);
}

export function puff(at: GridPoint, scale = 1): void {
  layer().spawnPuff(at, scale);
}

/** Viewport CSS px of a world point (scene units: x = gx, y = height, z = gz). */
export function project(x: number, y: number, z: number): { x: number; y: number } {
  const p = (app.engine as unknown as { project(x: number, y: number, z: number): { x: number; y: number } }).project(x, y, z);
  return { x: p.x, y: p.y };
}

/** Screen position of a character: feet, and roughly the top of the head. */
export function screenOf(seatId: SeatId): { feet: { x: number; y: number }; head: { x: number; y: number } } {
  const e = lead(seatId);
  const feet = project(e.feet.x, e.feet.y, e.feet.z);
  const head = project(e.feet.x, e.feet.y + 1.55, e.feet.z);
  return { feet, head };
}
