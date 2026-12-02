/**
 * Unit tests for the fixed 2:1 isometric `OrthographicCamera`:
 * - exact projection equivalence: every scene point `(gx, elevY / elevPxPerUnit, gz)` lands on
 *   `viewport / 2 + zoom × (IsoMath.gridToWorld(gx, gz, elevY) − center)` with sub-pixel error
 *   below 1e-4 px (floor points, elevated points, all 4 room corners, several zooms and targets),
 * - camera-facing sprite planes keep their 2D pixels exactly (`planePointAt`),
 * - `screenToGround` / `screenToWorld` round trips, exact drag pan, cursor-anchored zoom,
 *   room-fitting reset view (floor + back-wall art), Inspector-aware focus, bookmarks, the fixed
 *   (non-orbiting) view and minimap viewport corners.
 */
import { OrthographicCamera, Vector3 } from "three";

import { CameraController } from "./CameraController";
import { ZOOM_STEPS } from "./constants";
import { DEFAULT_ISO, gridToWorld, worldToGrid } from "./IsoMath";
import { elevPxPerUnit, planePointAt, pxPerUnit } from "./world3d";

function assert(condition: boolean, message: string): void {
  if (!condition) {
    throw new Error(`CameraController test failed: ${message}`);
  }
}

const VIEW_W = 1200;
const VIEW_H = 800;
const ROOM = { minGx: 0, minGz: 0, maxGx: 14, maxGz: 12 };
const SUBPIXEL = 1e-4;

function makeCamera(): CameraController {
  const camera = new CameraController();
  camera.setViewport(VIEW_W, VIEW_H);
  camera.setGridBounds(ROOM);
  camera.resetView(true);
  camera.update(1 / 60, true);
  return camera;
}

/** The exact 2D campus mapping of an iso world px point for the camera's current pose. */
function expectedScreen(camera: CameraController, wx: number, wy: number): { x: number; y: number } {
  const view = camera.viewState;
  return { x: VIEW_W / 2 + (wx - view.centerX) * view.zoom, y: VIEW_H / 2 + (wy - view.centerY) * view.zoom };
}

export function runCameraControllerTests(): { passed: number } {
  let passed = 0;
  const elevPx = elevPxPerUnit(DEFAULT_ISO);

  // 1. Real OrthographicCamera at azimuth 45°, elevation asin(0.5) = 30°, up = +Y, zero perspective.
  const camera = makeCamera();
  const cam = camera.sync();
  assert(cam instanceof OrthographicCamera, "the campus renders through a THREE.OrthographicCamera");
  const forward = cam.getWorldDirection(new Vector3());
  const expectedForward = new Vector3(-Math.cos(Math.PI / 6) / Math.SQRT2, -0.5, -Math.cos(Math.PI / 6) / Math.SQRT2);
  assert(forward.distanceTo(expectedForward) < 1e-9, "camera looks down the (−1, −, −1) diagonal at exactly 30° elevation");
  assert(Math.abs(cam.up.y - 1) < 1e-12 && Math.abs(cam.up.x) < 1e-12 && Math.abs(cam.up.z) < 1e-12, "camera up is +Y");
  assert(Math.abs(Math.asin(-forward.y) - Math.asin(0.5)) < 1e-12, "elevation is asin(0.5)");
  assert(Math.abs(elevPx - (128 / Math.SQRT2) * Math.cos(Math.PI / 6)) < 1e-9, "one unit of height spans pxPerUnit × cos 30° iso px");
  passed += 1;

  // 2. Pixel-identical projection to IsoMath.gridToWorld (floor, elevated points, room corners) at several zooms/targets.
  const poses: Array<{ zoomSteps: number; focus: [number, number] | null }> = [
    { zoomSteps: 0, focus: null },
    { zoomSteps: 3, focus: [3.25, 9.5] },
    { zoomSteps: -2, focus: [12, 1.75] },
    { zoomSteps: 6, focus: [7, 6] },
  ];
  let checked = 0;
  for (const pose of poses) {
    const c = makeCamera();
    if (pose.focus) c.focusGridPoint(pose.focus[0], pose.focus[1]);
    c.zoomBy(pose.zoomSteps);
    for (let i = 0; i < 4; i += 1) c.update(1 / 60, true);
    const points: Array<[number, number, number]> = [
      [7, 6, 0],
      [1.5, 10.25, 0],
      [12.75, 0.5, 0],
      [3.3, 4.7, 37.5],
      [9.1, 2.2, 140],
      [0, 0, 160],
      [ROOM.minGx, ROOM.minGz, 0],
      [ROOM.maxGx, ROOM.minGz, 0],
      [ROOM.maxGx, ROOM.maxGz, 0],
      [ROOM.minGx, ROOM.maxGz, 0],
      [ROOM.minGx, ROOM.minGz, 136.5],
      [ROOM.maxGx, ROOM.maxGz, -18],
    ];
    for (const [gx, gz, elevY] of points) {
      const p = c.project(gx, elevY / elevPx, gz);
      const w = gridToWorld(gx, gz, elevY, DEFAULT_ISO);
      const e = expectedScreen(c, w.x, w.y);
      assert(p.inFront, `point (${gx}, ${elevY}px, ${gz}) lies inside the depth range`);
      assert(Math.abs(p.x - e.x) < SUBPIXEL && Math.abs(p.y - e.y) < SUBPIXEL, `(${gx}, ${elevY}px, ${gz}) projects pixel-identically (Δ ${Math.abs(p.x - e.x)}, ${Math.abs(p.y - e.y)})`);
      checked += 1;
    }
  }
  assert(checked === poses.length * 12, "every pose checked every point");
  passed += 1;

  // 3. Vertical camera-facing sprite planes keep every authored 2D pixel exactly, at any depth.
  for (const ground of [
    { gx: 6.5, gz: 5.5 },
    { gx: 7.62, gz: 5.74 },
    { gx: 2.08, gz: 10.4 },
  ]) {
    for (const [wx, wy] of [
      [-73.4, 280.1],
      [12, 340],
      [96.5, 402.25],
    ] as const) {
      const q = planePointAt(ground, wx, wy, DEFAULT_ISO);
      assert(Math.abs(q.x + q.z - (ground.gx + ground.gz)) < 1e-12, "plane points share the ground's camera depth sum");
      const p = camera.project(q.x, q.y, q.z);
      const e = expectedScreen(camera, wx, wy);
      assert(Math.abs(p.x - e.x) < SUBPIXEL && Math.abs(p.y - e.y) < SUBPIXEL, `sprite pixel (${wx}, ${wy}) on plane (${ground.gx}, ${ground.gz}) stays exact`);
    }
  }
  // Horizontal extent maps 1:1 with pxPerUnit; vertical extent with the 1 / cos 30° stretch.
  const top = planePointAt({ gx: 5, gz: 5 }, 0, 100, DEFAULT_ISO);
  const bottom = planePointAt({ gx: 5, gz: 5 }, 0, 200, DEFAULT_ISO);
  assert(Math.abs((top.y - bottom.y) - 100 / (pxPerUnit(DEFAULT_ISO) * Math.cos(Math.PI / 6))) < 1e-9, "100 art px tall = 100 / (pxPerUnit × cos 30°) units");
  passed += 1;

  // 4. screenToGround / screenToWorld round trips and exact drag pan.
  for (const [gx, gz] of [
    [7, 6],
    [1.5, 10.25],
    [12.75, 0.5],
  ] as const) {
    const p = camera.project(gx, 0, gz);
    const back = camera.screenToGround(p.x, p.y);
    assert(Math.hypot(back.gx - gx, back.gz - gz) < 1e-6, `screen round trip returns (${gx}, ${gz})`);
    const world = camera.screenToWorld(p.x, p.y);
    const g = worldToGrid(world.x, world.y, DEFAULT_ISO);
    assert(Math.hypot(g.gx - gx, g.gz - gz) < 1e-6, `screenToWorld inverts the 2:1 mapping at (${gx}, ${gz})`);
    const raised = camera.project(gx, 1.3, gz);
    const onPlane = camera.screenToGround(raised.x, raised.y, 1.3);
    assert(Math.hypot(onPlane.gx - gx, onPlane.gz - gz) < 1e-6, `screenToGround on a raised plane returns (${gx}, ${gz})`);
  }
  const panned = makeCamera();
  const anchor = panned.project(6, 0, 6);
  panned.panBy(37, -21);
  panned.update(1 / 60, true);
  const moved = panned.project(6, 0, 6);
  assert(Math.abs(moved.x - anchor.x - 37) < 1e-6 && Math.abs(moved.y - anchor.y + 21) < 1e-6, "drag pan moves the floor exactly with the pointer");
  passed += 1;

  // 5. Cursor-anchored quantized wheel zoom keeps the floor point under the cursor fixed.
  const zoomed = makeCamera();
  const cursor = { x: 300, y: 520 };
  const before = zoomed.screenToGround(cursor.x, cursor.y);
  zoomed.zoomBy(2, cursor.x, cursor.y);
  for (let i = 0; i < 240; i += 1) zoomed.update(1 / 60, false);
  const after = zoomed.screenToGround(cursor.x, cursor.y);
  assert(zoomed.currentZoom > camera.currentZoom, "zooming in increases the zoom level");
  assert(ZOOM_STEPS.includes(zoomed.currentZoom), "wheel zoom settles on a quantized step");
  assert(Math.hypot(after.gx - before.gx, after.gz - before.gz) < 1e-6, "the floor point under the cursor stays put while zooming");
  passed += 1;

  // 6. Reset view: the largest quantized zoom framing the floor diamond, back-wall art and slab.
  const zoom = camera.currentZoom;
  assert(ZOOM_STEPS.includes(zoom), "reset view uses a quantized zoom step");
  const framed = [
    [ROOM.minGx, ROOM.minGz, 136],
    [ROOM.maxGx, ROOM.minGz, 136],
    [ROOM.minGx, ROOM.maxGz, 136],
    [ROOM.maxGx, ROOM.maxGz, -18],
    [ROOM.minGx, ROOM.maxGz, 0],
    [ROOM.maxGx, ROOM.minGz, 0],
  ] as const;
  for (const [gx, gz, elevY] of framed) {
    const p = camera.project(gx, elevY / elevPx, gz);
    assert(p.x >= 0 && p.x <= VIEW_W && p.y >= 0 && p.y <= VIEW_H, `room extreme (${gx}, ${gz}, ${elevY}px) is on screen after reset`);
  }
  const nextStep = ZOOM_STEPS[ZOOM_STEPS.indexOf(zoom) + 1];
  if (nextStep !== undefined) {
    const boxW = gridToWorld(ROOM.maxGx, ROOM.minGz, 0, DEFAULT_ISO).x - gridToWorld(ROOM.minGx, ROOM.maxGz, 0, DEFAULT_ISO).x;
    const boxH = gridToWorld(ROOM.maxGx, ROOM.maxGz, 0, DEFAULT_ISO).y + 30 - (gridToWorld(ROOM.minGx, ROOM.minGz, 0, DEFAULT_ISO).y - 140);
    assert(boxW * nextStep > VIEW_W * 0.94 || boxH * nextStep > VIEW_H * 0.94, "the next zoom step would no longer fit the room");
  }
  const leftX = camera.project(ROOM.minGx, 0, ROOM.maxGz).x;
  const rightX = camera.project(ROOM.maxGx, 0, ROOM.minGz).x;
  assert(Math.abs((leftX + rightX) / 2 - VIEW_W / 2) < 1e-6, "the room is centred horizontally");
  passed += 1;

  // 7. Inspector-aware focus: the point lands centred in the visible area left of the drawer.
  const focus = makeCamera();
  focus.focusGridPoint(4, 9, 400);
  focus.update(1 / 60, true);
  const f = focus.project(4, 0, 9);
  assert(Math.abs(f.x - (VIEW_W - 400) / 2) < 1e-6 && Math.abs(f.y - VIEW_H / 2) < 1e-6, "focused point is centred left of the drawer");
  const worldFocus = makeCamera();
  const w = gridToWorld(10.5, 2.5, 0, DEFAULT_ISO);
  worldFocus.focusWorldPoint(w.x, w.y, 0);
  worldFocus.update(1 / 60, true);
  const wf = worldFocus.project(10.5, 0, 2.5);
  assert(Math.abs(wf.x - VIEW_W / 2) < 1e-6 && Math.abs(wf.y - VIEW_H / 2) < 1e-6, "focusWorldPoint centres an iso world px point");
  passed += 1;

  // 8. Fixed view (rotation is a harmless no-op), bookmarks, and minimap viewport corners.
  const fixed = makeCamera();
  const pinned = fixed.project(3, 0, 8);
  fixed.rotateBy(1);
  for (let i = 0; i < 30; i += 1) fixed.update(1 / 60, false);
  const still = fixed.project(3, 0, 8);
  assert(Math.abs(still.x - pinned.x) < 1e-9 && Math.abs(still.y - pinned.y) < 1e-9, "rotation requests never move the fixed iso view");
  fixed.focusGridPoint(2, 3, 0, 1.5);
  fixed.update(1 / 60, true);
  fixed.saveBookmark("desk", "Desk");
  fixed.resetView(true);
  fixed.update(1 / 60, true);
  assert(fixed.goToBookmark("desk"), "bookmark exists");
  fixed.update(1 / 60, true);
  const bm = fixed.project(2, 0, 3);
  assert(Math.abs(bm.x - VIEW_W / 2) < 1e-6 && Math.abs(bm.y - VIEW_H / 2) < 1e-6 && fixed.currentZoom === 1.5, "bookmark restores centre and zoom");
  const corners = camera.viewportGridCorners();
  const screens: Array<[number, number]> = [
    [0, 0],
    [VIEW_W, 0],
    [VIEW_W, VIEW_H],
    [0, VIEW_H],
  ];
  corners.forEach((corner, i) => {
    const p = camera.project(corner.gx, 0, corner.gz);
    const [sx, sy] = screens[i] ?? [0, 0];
    assert(Math.abs(p.x - sx) < 1e-6 && Math.abs(p.y - sy) < 1e-6, `minimap viewport corner ${i} sits exactly under the screen corner`);
  });
  passed += 1;

  // 9. Combined two-finger pinch+pan translates the midpoint anchor accurately and release snaps around lastMid.
  const pinched = makeCamera();
  const prevMid = { x: 420, y: 380 };
  const currMid = { x: 470, y: 405 };
  const floorUnderPrev = pinched.screenToGround(prevMid.x, prevMid.y);
  const startZoom = pinched.currentZoom;
  pinched.pinchZoom(startZoom * 1.35, prevMid.x, prevMid.y, currMid.x, currMid.y);
  pinched.update(1 / 60, true);
  const projectedAfter = pinched.project(floorUnderPrev.gx, 0, floorUnderPrev.gz);
  assert(
    Math.abs(projectedAfter.x - currMid.x) < 1e-4 && Math.abs(projectedAfter.y - currMid.y) < 1e-4,
    `pinch+pan moves floor anchor from prevMid to currMid (got ${projectedAfter.x.toFixed(2)}, ${projectedAfter.y.toFixed(2)})`,
  );
  // Single-finger release snaps zoom anchored at lastMid (currMid), NOT an unrelated lifted finger coordinate.
  const floorAtMid = pinched.screenToGround(currMid.x, currMid.y);
  pinched.snapZoom(currMid.x, currMid.y);
  for (let i = 0; i < 120; i += 1) pinched.update(1 / 60, false);
  const afterSnap = pinched.screenToGround(currMid.x, currMid.y);
  assert(Math.hypot(afterSnap.gx - floorAtMid.gx, afterSnap.gz - floorAtMid.gz) < 1e-4, "snapZoom keeps lastMid anchored after pinch release");
  passed += 1;

  // 10. Pinch-zoom at pan boundary applies a single final clamp (zero intermediate pan-before-zoom drift, P2-1).
  // At `centerX === minX`, a pre-zoom `panBy(+40, 0)` would clip against `minX` before zoom pulls `centerX`
  // back into the valid interior; pinning the pre-pinch ground anchor directly onto `currMid` has 0 px drift.
  const edgeCam = makeCamera();
  edgeCam.panBy(50000, 0);
  edgeCam.update(1 / 60, true);
  const edgePrevMid = { x: 1050, y: 400 };
  const edgeCurrMid = { x: 1090, y: 400 };
  const edgeAnchor = edgeCam.screenToGround(edgePrevMid.x, edgePrevMid.y);
  edgeCam.pinchZoom(edgeCam.currentZoom * 1.6, edgePrevMid.x, edgePrevMid.y, edgeCurrMid.x, edgeCurrMid.y);
  edgeCam.update(1 / 60, true);
  const edgeProjected = edgeCam.project(edgeAnchor.gx, 0, edgeAnchor.gz);
  assert(
    Math.abs(edgeProjected.x - edgeCurrMid.x) < 1e-4 && Math.abs(edgeProjected.y - edgeCurrMid.y) < 1e-4,
    `pinchZoom near pan boundary lands anchor directly at currMid with zero intermediate clamp drift (Δx=${Math.abs(edgeProjected.x - edgeCurrMid.x).toFixed(4)})`,
  );
  passed += 1;

  // 11. Keyboard pan respects `isInteractive` gate and `clearHeldKeys()` halts active pan immediately (P1-6).
  const keyCam = makeCamera();
  let interactive = false;
  const listeners = new Map<string, Set<EventListenerOrEventListenerObject>>();
  const fakeTarget = {
    addEventListener(type: string, fn: EventListenerOrEventListenerObject) {
      let set = listeners.get(type);
      if (!set) {
        set = new Set();
        listeners.set(type, set);
      }
      set.add(fn);
    },
    removeEventListener(type: string, fn: EventListenerOrEventListenerObject) {
      listeners.get(type)?.delete(fn);
    },
  } as unknown as Window;
  const fire = (type: string, code = "", key = ""): void => {
    for (const fn of listeners.get(type) ?? []) {
      const ev = {
        code,
        key,
        ctrlKey: false,
        metaKey: false,
        altKey: false,
        target: null,
        defaultPrevented: false,
        preventDefault: () => undefined,
      } as unknown as Event;
      if (typeof fn === "function") fn(ev);
    }
  };
  const wakes: string[] = [];
  const detach = keyCam.attachKeyboard(fakeTarget, () => interactive, () => wakes.push("input"));
  const g = globalThis as Record<string, unknown>;
  const prevElement = g.Element;
  const prevDocument = g.document;
  g.Element = class FakeElement {};
  g.document = { activeElement: null, querySelector: () => null };
  try {
    const startCenter = keyCam.viewState.centerX;
    fire("keydown", "KeyD", "d");
    keyCam.update(0.1, true);
    assert(Math.abs(keyCam.viewState.centerX - startCenter) < 1e-9, "keydown ignored while renderer is non-interactive");
    interactive = true;
    fire("keydown", "KeyD", "d");
    assert(keyCam.hasActiveInput(), "accepted pan key keeps demand-driven rendering awake");
    keyCam.update(0.1, true);
    const afterPan = keyCam.viewState.centerX;
    assert(afterPan > startCenter + 1, "held WASD pans while renderer is interactive");
    keyCam.clearHeldKeys();
    interactive = false;
    keyCam.update(0.1, true);
    assert(Math.abs(keyCam.viewState.centerX - afterPan) < 1e-9, "clearHeldKeys stops active keyboard pan immediately");
    fire("keydown", "KeyD", "d");
    keyCam.update(0.1, true);
    assert(Math.abs(keyCam.viewState.centerX - afterPan) < 1e-9, "subsequent keydown ignored while non-interactive");
    assert(!keyCam.hasActiveInput(), "cleared keys and settled pose allow the camera to sleep");
    interactive = true;
    const zoomBefore = keyCam.currentZoom;
    fire("keydown", "Equal", "+");
    assert(keyCam.hasActiveInput(), "keyboard zoom is active until it settles");
    keyCam.update(0.05, true);
    assert(keyCam.currentZoom > zoomBefore && !keyCam.hasActiveInput(), "reduced-motion keyboard zoom settles");
    assert(wakes.length === 2, "only accepted pan and zoom wake the engine");
    keyCam.fling(200, 0, false);
    assert(keyCam.hasActiveInput(), "fling keeps ticking");
    for (let i = 0; i < 100; i += 1) keyCam.update(0.05, false);
    assert(!keyCam.hasActiveInput(), "settled fling releases demand-driven rendering");
  } finally {
    detach();
    if (prevElement === undefined) delete g.Element;
    else g.Element = prevElement;
    if (prevDocument === undefined) delete g.document;
    else g.document = prevDocument;
  }
  passed += 1;

  return { passed };
}
