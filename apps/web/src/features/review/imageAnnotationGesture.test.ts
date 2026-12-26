import {
  INITIAL_ANNOTATION_GESTURE,
  beginAnnotationDrag,
  cancelAnnotationDrag,
  finishAnnotationDrag,
  interruptAnnotationByMultiTouch,
  moveAnnotationDrag,
  normalizeNormalizedBoxDrag,
  releaseMultiTouchBlock,
} from "./imageAnnotationGesture";

function assert(condition: unknown, message: string): void {
  if (!condition) throw new Error(`imageAnnotationGesture.test: ${message}`);
}

const BOUNDS_800x600 = { left: 0, top: 0, right: 800, bottom: 600, width: 800, height: 600 };

export function runImageAnnotationGestureTests(): { passed: number } {
  // 1) Exact pinch replay in box mode (800x600 full image):
  //    Finger 1 down at (300,200), Finger 2 joins at (500,400) -> multi-touch interrupt cancels drag,
  //    Finger 1 moves to (200,100) and lifts -> NO box emitted; Finger 2 lifts -> NO box emitted.
  {
    let state = INITIAL_ANNOTATION_GESTURE;
    const start = beginAnnotationDrag(state, {
      annotating: true,
      mode: "box",
      pointerId: 1,
      button: 0,
      clientX: 300,
      clientY: 200,
      bounds: BOUNDS_800x600,
    });
    assert(start.started && start.state.drag !== null, "first touch begins provisional drag");
    state = start.state;

    // Second finger lands for two-finger pinch.
    const interrupted = interruptAnnotationByMultiTouch(state);
    assert(interrupted.cancelledPointerId === 1, "first finger drag is cancelled on second touch");
    assert(interrupted.state.drag === null && interrupted.state.gestureBlocked, "gesture is blocked until all lift");
    state = interrupted.state;

    // Scaled overlay bounds after pinch; finger 1 moves to (200, 100) and lifts.
    const zoomedBounds = { left: -400, top: -300, right: 1200, bottom: 900, width: 1600, height: 1200 };
    state = moveAnnotationDrag(state, { pointerId: 1, clientX: 200, clientY: 100, bounds: zoomedBounds });
    const finger1Up = finishAnnotationDrag(state, { pointerId: 1, clientX: 200, clientY: 100, bounds: zoomedBounds });
    assert(finger1Up.completed === null, "releasing finger 1 after pinch must not create a box");
    state = finger1Up.state;

    // While finger 2 is still down, a stray pointer down/up must stay blocked too.
    const strayStart = beginAnnotationDrag(state, {
      annotating: true,
      mode: "box",
      pointerId: 3,
      button: 0,
      clientX: 400,
      clientY: 300,
      bounds: zoomedBounds,
    });
    assert(!strayStart.started, "new drag stays blocked until all touch fingers lift");

    // All fingers lift -> normal annotation resumes cleanly.
    state = releaseMultiTouchBlock(state);
    assert(!state.gestureBlocked, "block clears once all fingers lift");
    const realStart = beginAnnotationDrag(state, {
      annotating: true,
      mode: "box",
      pointerId: 4,
      button: 0,
      clientX: 100,
      clientY: 100,
      bounds: BOUNDS_800x600,
    });
    assert(realStart.started, "normal drag resumes after full release");
    const realEnd = finishAnnotationDrag(realStart.state, {
      pointerId: 4,
      clientX: 260,
      clientY: 220,
      bounds: BOUNDS_800x600,
    });
    assert(realEnd.completed?.shape === "box", "completed drag after release creates a box");
  }

  // 2) Pin mode during two-finger pinch never drops an accidental pin.
  {
    let state = INITIAL_ANNOTATION_GESTURE;
    state = beginAnnotationDrag(state, {
      annotating: true,
      mode: "pin",
      pointerId: 10,
      button: 0,
      clientX: 300,
      clientY: 200,
      bounds: BOUNDS_800x600,
    }).state;
    state = interruptAnnotationByMultiTouch(state).state;
    const up = finishAnnotationDrag(state, { pointerId: 10, clientX: 300, clientY: 200, bounds: BOUNDS_800x600 });
    assert(up.completed === null, "pinch in pin mode must not drop a pin");

    state = releaseMultiTouchBlock(state);
    const tapStart = beginAnnotationDrag(state, {
      annotating: true,
      mode: "pin",
      pointerId: 11,
      button: 0,
      clientX: 400,
      clientY: 300,
      bounds: BOUNDS_800x600,
    });
    const tapEnd = finishAnnotationDrag(tapStart.state, {
      pointerId: 11,
      clientX: 400,
      clientY: 300,
      bounds: BOUNDS_800x600,
    });
    assert(
      tapEnd.completed?.shape === "pin" && tapEnd.completed.point.x === 0.5 && tapEnd.completed.point.y === 0.5,
      "single tap after pinch ends drops a pin accurately",
    );
  }

  // 3) Wheel zoom mid-drag cancels the active drag so releasing the mouse never produces a phantom box.
  {
    let state = INITIAL_ANNOTATION_GESTURE;
    state = beginAnnotationDrag(state, {
      annotating: true,
      mode: "box",
      pointerId: 20,
      button: 0,
      clientX: 100,
      clientY: 100,
      bounds: BOUNDS_800x600,
    }).state;
    const cancelled = cancelAnnotationDrag(state);
    assert(cancelled.cancelledPointerId === 20 && cancelled.state.drag === null, "wheel transform cancels in-flight drag");
    const up = finishAnnotationDrag(cancelled.state, {
      pointerId: 20,
      clientX: 300,
      clientY: 300,
      bounds: BOUNDS_800x600,
    });
    assert(up.completed === null, "releasing after wheel cancellation emits no box");
  }

  // 4) Normalized box computation respects minDragPx at current bounds without screen-origin drift.
  {
    const tiny = normalizeNormalizedBoxDrag({ x: 0.5, y: 0.5 }, { x: 0.505, y: 0.505 }, BOUNDS_800x600, 8);
    assert(tiny === null, "sub-threshold drag rejected");
    const valid = normalizeNormalizedBoxDrag({ x: 0.25, y: 0.25 }, { x: 0.5, y: 0.5 }, BOUNDS_800x600, 8);
    assert(
      valid !== null && valid.x === 0.25 && valid.y === 0.25 && valid.width === 0.25 && valid.height === 0.25,
      "normalized drag preserves exact image-space coordinates",
    );
  }

  return { passed: 4 };
}
