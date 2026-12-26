import {
  DOUBLE_CLICK_IMAGE_ZOOM,
  IDENTITY_IMAGE_ZOOM,
  MAX_IMAGE_ZOOM,
  MIN_IMAGE_ZOOM,
  clampImageZoom,
  computeFitSize,
  panImageBy,
  pinchImageTransform,
  wheelDeltaToScale,
  zoomImageAtPoint,
} from "./imageZoomMath";

function assert(condition: unknown, message: string): void {
  if (!condition) throw new Error(`imageZoomMath.test: ${message}`);
}

function approx(a: number, b: number, eps = 1e-4): boolean {
  return Math.abs(a - b) <= eps;
}

export function runImageZoomMathTests(): { passed: number } {
  // 1) Clamping respects [MIN, MAX] and resets translation at 1x.
  const atMin = clampImageZoom({ scale: 0.4, tx: 80, ty: -40 }, 800, 600);
  assert(atMin.scale === MIN_IMAGE_ZOOM && atMin.tx === 0 && atMin.ty === 0, "scale below 1 resets to identity");

  const atMax = clampImageZoom({ scale: 20, tx: 99999, ty: -99999 }, 800, 600);
  assert(atMax.scale === MAX_IMAGE_ZOOM, "scale clamps to MAX_IMAGE_ZOOM");
  assert(approx(atMax.tx, (800 * (MAX_IMAGE_ZOOM - 1)) / 2), "tx clamps to stage edge");
  assert(approx(atMax.ty, -(600 * (MAX_IMAGE_ZOOM - 1)) / 2), "ty clamps to stage edge");

  // 2) Cursor-anchored zoom keeps the hovered image point stationary under the cursor.
  const cursorX = 120;
  const cursorY = -80;
  const zoomed = zoomImageAtPoint(IDENTITY_IMAGE_ZOOM, 2, cursorX, cursorY, 800, 600);
  assert(approx(zoomed.scale, 2), "zooms to target scale");
  assert(approx(zoomed.tx, -120) && approx(zoomed.ty, 80), "zoom anchors around cursor");

  const zoomedBack = zoomImageAtPoint(zoomed, 1, cursorX, cursorY, 800, 600);
  assert(zoomedBack.scale === 1 && zoomedBack.tx === 0 && zoomedBack.ty === 0, "zooming back to 1x recenters cleanly");

  // 3) Portrait image (300x600 in 800x600 stage): zooming from the right letterbox margin (x=390)
  //    to 4x MUST keep the image flush inside the viewport, never panning it off-screen.
  const portraitFit = computeFitSize(800, 600, 300, 600);
  assert(approx(portraitFit.width, 300) && approx(portraitFit.height, 600), "portrait fit is 300x600");
  const portrait4x = zoomImageAtPoint(IDENTITY_IMAGE_ZOOM, 4, 390, 0, 800, 600, portraitFit);
  // Scaled width = 1200 in 800 viewport -> maxTx = (1200 - 800) / 2 = 200; right edge stays at +400.
  assert(approx(portrait4x.tx, -200), `portrait 4x tx must clamp to -200, got ${portrait4x.tx}`);
  const portraitLeftEdge = portrait4x.tx - (portraitFit.width * portrait4x.scale) / 2;
  const portraitRightEdge = portrait4x.tx + (portraitFit.width * portrait4x.scale) / 2;
  assert(portraitLeftEdge <= -400 && portraitRightEdge >= 400, "portrait 4x fills the horizontal viewport without blank space");
  // At 2x, scaled width is 600 <= 800 so horizontal pan stays centered (0) while vertical pan reaches ±300.
  const portrait2xPan = panImageBy({ scale: 2, tx: 0, ty: 0 }, 500, -500, 800, 600, portraitFit);
  assert(approx(portrait2xPan.tx, 0) && approx(portrait2xPan.ty, -300), "portrait 2x centers X and clamps Y to ±300");

  // 4) Landscape image (1200x300 in 800x600 stage -> fit 800x200) clamps vertical axis strictly.
  const landscapeFit = computeFitSize(800, 600, 1200, 300);
  assert(approx(landscapeFit.width, 800) && approx(landscapeFit.height, 200), "landscape fit is 800x200");
  const landscape2x = panImageBy({ scale: 2, tx: 0, ty: 0 }, -600, 600, 800, 600, landscapeFit);
  // 2x height = 400 <= 600 -> ty stays 0; 2x width = 1600 -> maxTx = 400.
  assert(approx(landscape2x.tx, -400) && approx(landscape2x.ty, 0), "landscape 2x clamps X to ±400 and centers Y");
  const landscape4x = panImageBy({ scale: 4, tx: 0, ty: 0 }, 0, 500, 800, 600, landscapeFit);
  // 4x height = 800 > 600 -> maxTy = (800 - 600) / 2 = 100.
  assert(approx(landscape4x.ty, 100), `landscape 4x clamps Y to 100, got ${landscape4x.ty}`);

  // 5) Viewport resize reclamps pan against the new fit dimensions.
  const resizedFit = computeFitSize(1400, 600, 300, 600);
  const reclamped = clampImageZoom(portrait4x, 1400, 600, resizedFit);
  // 300*4 = 1200 <= 1400 -> X must recenter to 0 after widening the viewport!
  assert(approx(reclamped.tx, 0), `widening viewport past scaled image width must recenter tx, got ${reclamped.tx}`);

  // 6) Pan is ignored at 1x and bounded when zoomed (default full-stage fit).
  assert(panImageBy(IDENTITY_IMAGE_ZOOM, 50, 50, 800, 600) === IDENTITY_IMAGE_ZOOM, "panning at 1x is a no-op");
  const panned = panImageBy({ scale: DOUBLE_CLICK_IMAGE_ZOOM, tx: 0, ty: 0 }, 5000, -5000, 800, 600);
  assert(approx(panned.tx, (800 * 1.5) / 2) && approx(panned.ty, -(600 * 1.5) / 2), "panning clamps to bounds");

  // 7) Wheel delta zooms in on negative deltaY and out on positive deltaY, for both mouse wheel and ctrl+pinch.
  const wheelIn = wheelDeltaToScale(1, -120, 0, false);
  assert(wheelIn > 1.2 && wheelIn < 1.5, `mouse wheel zoom-in feels smooth: ${wheelIn}`);
  const wheelOut = wheelDeltaToScale(wheelIn, 120, 0, false);
  assert(approx(wheelOut, 1, 0.03), `mouse wheel zoom-out returns near 1: ${wheelOut}`);
  const pinchIn = wheelDeltaToScale(1, -30, 0, true);
  assert(pinchIn > 1.25 && pinchIn < 1.5, `trackpad ctrl+wheel pinch zooms smoothly: ${pinchIn}`);

  // 8) Two-finger touch pinch scales by distance ratio and follows midpoint translation within fit bounds.
  const viewport = { left: 100, top: 50, width: 800, height: 600 };
  const pinched = pinchImageTransform(
    IDENTITY_IMAGE_ZOOM,
    { x: 450, y: 350 },
    { x: 550, y: 350 },
    { x: 400, y: 370 },
    { x: 600, y: 370 },
    viewport,
  );
  assert(approx(pinched.scale, 2), `pinch doubles scale when finger distance doubles: ${pinched.scale}`);
  assert(approx(pinched.tx, 0) && approx(pinched.ty, 20), `pinch tracks midpoint pan: (${pinched.tx}, ${pinched.ty})`);

  return { passed: 8 };
}
