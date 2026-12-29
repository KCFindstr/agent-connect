/** Build Mode gestures on the canvas: a click or tap opens the quick actions, a drag moves, a carpet edge resizes. */
import type { CampusSnapshot, ObjectId, TownObject } from "@acr/shared-types";

import { createDemoWorld } from "../services/demo/world";
import { getFurnitureManifest } from "./assetPacks";
import type { CameraController } from "./CameraController";
import { CampusEngine } from "./CampusEngine";
import { placementCells, rugBounds } from "./furnitureGeometry";
import { InputRouter } from "./InputRouter";
import type { InputRouterHandlers } from "./InputRouter";
import { computePodLayouts, indexScene } from "./sceneModel";
import type { BuildPlacementPreview, GridPoint } from "./types";

function assert(condition: unknown, message: string): asserts condition {
  if (!condition) throw new Error(`buildModeInput: ${message}`);
}

/** The engine parts a gesture touches; the real ones need WebGL. */
interface EngineInternals {
  status: string;
  layers: unknown;
  pack: unknown;
  index: ReturnType<typeof indexScene>;
  podLayouts: ReturnType<typeof computePodLayouts>;
  camera: CameraController;
  buildActionsPinned: boolean;
  buildActionsHold: { dx: number; dy: number } | null;
  inputHandlers(): InputRouterHandlers;
  pushOverlayFrame(): void;
}

/** Members other than the given ones become `fallback()`: a method that does nothing, or a layer of such methods. */
function stub(members: Record<string, unknown>, fallback: () => unknown): unknown {
  return new Proxy(members, { get: (target, name) => (typeof name === "string" && name in target ? target[name] : fallback()) });
}
const stubLayer = (members: Record<string, unknown>): unknown => stub(members, () => () => undefined);

type PointerKind = "touch" | "mouse";

function setup(snapshot: CampusSnapshot) {
  const pickedUp: ObjectId[] = [];
  const placed: BuildPlacementPreview[] = [];
  const engine = new CampusEngine({
    callbacks: { onBuildPickUp: (id) => void pickedUp.push(id), onBuildPlace: (preview) => void placed.push(preview) },
  });
  const inner = engine as unknown as EngineInternals;
  const furniture = getFurnitureManifest("fantasy");
  const { camera } = inner;
  camera.setViewport(1180, 820);
  inner.index = indexScene(snapshot, furniture);
  inner.podLayouts = computePodLayouts(inner.index, furniture);
  camera.setGridBounds(inner.index.bounds);
  camera.resetView(true);
  const over = (o: TownObject, p: GridPoint): boolean => placementCells(furniture, o).some((c) => c.gx === Math.floor(p.gx) && c.gz === Math.floor(p.gz));
  inner.pack = { furniture };
  inner.layers = stub({
    characters: stubLayer({ isDragging: false, hitTestRayWithDepth: () => null }),
    furniture: stubLayer({
      hitTestRayWithDepth: () => null,
      hitTestFootprint: (p: GridPoint) => {
        const o = inner.index.objects.find((candidate) => candidate.kind !== "rug_pod" && over(candidate, p));
        return o ? { kind: "object", objectId: o.id } : null;
      },
      getObjectCenter: () => null,
      getObjectScreenTop: (id: ObjectId) => {
        const o = inner.index.objectsById.get(id);
        return o ? camera.project(o.gx + 0.5, 1, o.gz + 0.5) : null;
      },
    }),
    tileMap: stubLayer({
      hitTestPodRug: (p: GridPoint) =>
        inner.podLayouts.find(({ rug }) => p.gx >= rug.minGx && p.gx < rug.maxGx && p.gz >= rug.minGz && p.gz < rug.maxGz)?.projectId ?? null,
    }),
    fx: stubLayer({ mentionTarget: null }),
  }, () => stubLayer({}));
  inner.status = "ready";
  engine.setBuildMode({ enabled: true, draft: null });

  const canvas = Object.assign(new EventTarget(), { getBoundingClientRect: () => ({ left: 0, top: 0 }) });
  new InputRouter(canvas as unknown as HTMLElement, camera, inner.inputHandlers());
  const send = (type: string, kind: PointerKind, at: GridPoint): void => {
    const { x, y } = camera.project(at.gx, 0, at.gz);
    const init = { pointerId: 1, pointerType: kind, button: 0, buttons: type === "pointerup" ? 0 : 1, clientX: x, clientY: y };
    canvas.dispatchEvent(Object.assign(new Event(type, { cancelable: true }), init));
  };
  return {
    engine,
    inner,
    pickedUp,
    placed,
    tap: (kind: PointerKind, at: GridPoint): void => {
      send("pointerdown", kind, at);
      send("pointerup", kind, at);
    },
    drag: (kind: PointerKind, from: GridPoint, to: GridPoint): void => {
      send("pointerdown", kind, from);
      send("pointermove", kind, { gx: (from.gx + to.gx) / 2, gz: (from.gz + to.gz) / 2 });
      send("pointermove", kind, to);
      send("pointerup", kind, to);
    },
    shown: (): ObjectId | null => {
      const item = engine.overlay.getItems().find((i) => i.kind === "build_actions");
      return item?.kind === "build_actions" ? item.objectId : null;
    },
  };
}

export function runBuildModeInputTests(): { passed: number } {
  let passed = 0;
  const base = createDemoWorld("en").snapshot;
  const carpet = base.objects.find((o) => o.kind === "rug_pod" && o.projectId !== null);
  const plant = base.objects.find((o) => o.assetId === "prop_plant");
  assert(carpet && plant, "the demo has a carpet and a plant");
  // An otherwise empty room, so every carpet tile is free to press.
  const snapshot: CampusSnapshot = {
    ...base,
    seats: [],
    objects: [
      { ...carpet, gx: 2, gz: 2, rot: 0, metadata: { w: 4, h: 4 } },
      { ...plant, gx: 9, gz: 7, rot: 0 },
    ],
  };
  const onPlant = { gx: 9.5, gz: 7.5 };
  const onCarpet = { gx: 4, gz: 4 };
  const onFloor = { gx: 8.5, gz: 1.5 };

  for (const kind of ["touch", "mouse"] as const) {
    // 1. A click or tap opens the quick actions and picks nothing up; one elsewhere closes them.
    const t = setup(snapshot);
    t.tap(kind, onPlant);
    assert(t.shown() === plant.id && t.pickedUp.length === 0, `${kind}: furniture shows its actions instead of being picked up`);
    t.engine.clearHoverState();
    assert(t.shown() === plant.id, `${kind}: the actions stay when the pointer or the camera moves`);
    t.tap(kind, onCarpet);
    assert(t.shown() === carpet.id && t.pickedUp.length === 0, `${kind}: a carpet shows its actions too`);
    t.tap(kind, onFloor);
    assert(t.shown() === null, `${kind}: the open floor closes them`);

    // 2. Dragging a carpet moves it at its size; dragging its edge resizes it.
    t.drag(kind, onCarpet, { gx: 5, gz: 6 });
    const moved = t.placed.at(-1);
    assert(moved?.movingObjectId === carpet.id && moved.gx === 3 && moved.gz === 4, `${kind}: the carpet moves with the pointer`);
    assert(moved.rugSize === undefined && moved.cells.length === 16, `${kind}: a move keeps the carpet's size`);
    t.engine.setBuildMode({ enabled: true, draft: null });
    t.drag(kind, { gx: 6, gz: 4 }, { gx: 8, gz: 4 });
    const resized = t.placed.at(-1);
    assert(resized?.gx === 2 && resized.rugSize?.w === 6 && resized.rugSize.h === 4, `${kind}: the edge resizes the carpet`);
    assert(t.pickedUp.join() === carpet.id, `${kind}: only the move picked the carpet up`);
  }
  passed += 2;

  // 3. A finger resizes a little further inside the edge than a mouse pointer, which moves the carpet there.
  const nearEdge = { gx: 5.6, gz: 4 };
  assert(rugBounds(snapshot.objects[0]!).maxGx === 6, "the carpet ends at 6");
  const finger = setup(snapshot);
  finger.drag("touch", nearEdge, { gx: 8, gz: 4 });
  assert(finger.placed.at(-1)?.rugSize?.w === 6, "a finger near the edge resizes");
  const pointer = setup(snapshot);
  pointer.drag("mouse", nearEdge, { gx: 6.5, gz: 4 });
  assert(pointer.placed.at(-1)?.rugSize === undefined && pointer.placed.at(-1)?.gx === 3, "a mouse pointer there moves");
  passed += 1;

  // 4. A turn from the actions keeps them open where they are until the pointer leaves the bar.
  const turning = setup(snapshot);
  turning.tap("mouse", onPlant);
  turning.inner.pushOverlayFrame();
  turning.engine.setBuildActionsHover(true);
  assert(turning.engine.turnFromBuildActions(plant.id, 1), "the plant turns");
  assert(turning.placed.at(-1)?.rot === 1 && turning.shown() === plant.id && turning.inner.buildActionsHold !== null, "the bar stays under the pointer");
  turning.engine.setBuildActionsHover(false);
  assert(turning.shown() === plant.id && turning.inner.buildActionsPinned && turning.inner.buildActionsHold === null, "leaving the bar moves it back over the piece");
  turning.engine.setBuildMode({ enabled: false, draft: null });
  assert(turning.shown() === null, "leaving Build Mode closes the actions");
  passed += 1;

  return { passed };
}
