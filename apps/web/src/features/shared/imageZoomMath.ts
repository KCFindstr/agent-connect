/**
 * Pure zoom & pan transform math for `ZoomableImageStage`.
 * Coordinates are centered on the viewport so `scale = 1, tx = 0, ty = 0` fits the image cleanly,
 * and higher zoom levels clamp each axis against the image's actual `object-contain` fit size
 * rather than the outer letterboxed stage so the image can never be panned out of view.
 */

export const MIN_IMAGE_ZOOM = 1;
export const MAX_IMAGE_ZOOM = 8;
export const IMAGE_ZOOM_STEP = 1.25;
export const DOUBLE_CLICK_IMAGE_ZOOM = 2.5;

export interface ImageZoomTransform {
  scale: number;
  tx: number;
  ty: number;
}

export interface Point2D {
  x: number;
  y: number;
}

export interface Size2D {
  width: number;
  height: number;
}

export interface ViewportRect {
  left: number;
  top: number;
  width: number;
  height: number;
}

export const IDENTITY_IMAGE_ZOOM: ImageZoomTransform = { scale: 1, tx: 0, ty: 0 };

function clamp(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, value));
}

export function clampImageScale(scale: number): number {
  if (!Number.isFinite(scale) || scale <= MIN_IMAGE_ZOOM + 0.005) return MIN_IMAGE_ZOOM;
  return Math.min(MAX_IMAGE_ZOOM, scale);
}

/**
 * Returns the displayed size of an `object-contain` image at `scale = 1` inside the viewport.
 * Falls back to the viewport size when natural dimensions are not yet loaded.
 */
export function computeFitSize(
  viewportWidth: number,
  viewportHeight: number,
  naturalWidth: number,
  naturalHeight: number,
): Size2D {
  const vw = Math.max(0, viewportWidth);
  const vh = Math.max(0, viewportHeight);
  if (vw <= 0 || vh <= 0) return { width: 0, height: 0 };
  if (naturalWidth <= 0 || naturalHeight <= 0) return { width: vw, height: vh };
  const fitScale = Math.min(vw / naturalWidth, vh / naturalHeight);
  return { width: naturalWidth * fitScale, height: naturalHeight * fitScale };
}

/**
 * Clamps scale and pan offsets against the image's actual rendered bounds (`contentSize * scale`)
 * inside `(viewportWidth, viewportHeight)`. Axes where the zoomed image still fits inside the
 * viewport stay centered (`maxOffset = 0`); larger axes stop flush with the viewport edges.
 */
export function clampImageZoom(
  transform: ImageZoomTransform,
  viewportWidth: number,
  viewportHeight: number,
  contentSize?: Size2D,
): ImageZoomTransform {
  const scale = clampImageScale(transform.scale);
  if (scale <= MIN_IMAGE_ZOOM) return IDENTITY_IMAGE_ZOOM;
  const vw = Math.max(0, viewportWidth);
  const vh = Math.max(0, viewportHeight);
  const cw = contentSize && contentSize.width > 0 ? contentSize.width : vw;
  const ch = contentSize && contentSize.height > 0 ? contentSize.height : vh;
  const maxTx = Math.max(0, (cw * scale - vw) / 2);
  const maxTy = Math.max(0, (ch * scale - vh) / 2);
  const tx = Number.isFinite(transform.tx) ? clamp(transform.tx, -maxTx, maxTx) : 0;
  const ty = Number.isFinite(transform.ty) ? clamp(transform.ty, -maxTy, maxTy) : 0;
  return { scale, tx, ty };
}

/** Zooms to `nextScale` while keeping the image point under `(offsetX, offsetY)` (relative to stage center) fixed. */
export function zoomImageAtPoint(
  current: ImageZoomTransform,
  nextScale: number,
  offsetX: number,
  offsetY: number,
  viewportWidth: number,
  viewportHeight: number,
  contentSize?: Size2D,
): ImageZoomTransform {
  const targetScale = clampImageScale(nextScale);
  if (targetScale <= MIN_IMAGE_ZOOM) return IDENTITY_IMAGE_ZOOM;
  const baseScale = clampImageScale(current.scale);
  const ratio = targetScale / baseScale;
  const tx = offsetX - (offsetX - current.tx) * ratio;
  const ty = offsetY - (offsetY - current.ty) * ratio;
  return clampImageZoom({ scale: targetScale, tx, ty }, viewportWidth, viewportHeight, contentSize);
}

/** Translates the zoomed image by `(dx, dy)` screen pixels, clamped to the fitted image bounds. */
export function panImageBy(
  current: ImageZoomTransform,
  dx: number,
  dy: number,
  viewportWidth: number,
  viewportHeight: number,
  contentSize?: Size2D,
): ImageZoomTransform {
  if (current.scale <= MIN_IMAGE_ZOOM) return IDENTITY_IMAGE_ZOOM;
  return clampImageZoom(
    { scale: current.scale, tx: current.tx + dx, ty: current.ty + dy },
    viewportWidth,
    viewportHeight,
    contentSize,
  );
}

/** Converts a wheel or trackpad-pinch (`ctrlKey`) event delta into the next zoom scale. */
export function wheelDeltaToScale(
  currentScale: number,
  deltaY: number,
  deltaMode: number,
  ctrlKey: boolean,
): number {
  if (!Number.isFinite(deltaY) || deltaY === 0) return clampImageScale(currentScale);
  const normalizedPx = deltaMode === 1 ? deltaY * 16 : deltaMode === 2 ? deltaY * 240 : deltaY;
  const sensitivity = ctrlKey ? 0.01 : 0.0022;
  const factor = clamp(Math.exp(-normalizedPx * sensitivity), 0.5, 2);
  const rawNext = clampImageScale(currentScale) * factor;
  if (rawNext < MIN_IMAGE_ZOOM + 0.02 && normalizedPx > 0) return MIN_IMAGE_ZOOM;
  return clampImageScale(rawNext);
}

/** Applies one two-finger pinch + pan step from previous to current pointer positions in viewport coordinates. */
export function pinchImageTransform(
  current: ImageZoomTransform,
  prevA: Point2D,
  prevB: Point2D,
  nextA: Point2D,
  nextB: Point2D,
  viewport: ViewportRect,
  contentSize?: Size2D,
): ImageZoomTransform {
  const prevDist = Math.hypot(prevB.x - prevA.x, prevB.y - prevA.y);
  const nextDist = Math.hypot(nextB.x - nextA.x, nextB.y - nextA.y);
  const prevMidX = (prevA.x + prevB.x) / 2;
  const prevMidY = (prevA.y + prevB.y) / 2;
  const nextMidX = (nextA.x + nextB.x) / 2;
  const nextMidY = (nextA.y + nextB.y) / 2;

  const centerX = viewport.left + viewport.width / 2;
  const centerY = viewport.top + viewport.height / 2;
  const nextScale = prevDist >= 1 && nextDist >= 1 ? current.scale * (nextDist / prevDist) : current.scale;
  const zoomed = zoomImageAtPoint(
    current,
    nextScale,
    prevMidX - centerX,
    prevMidY - centerY,
    viewport.width,
    viewport.height,
    contentSize,
  );
  return panImageBy(
    zoomed,
    nextMidX - prevMidX,
    nextMidY - prevMidY,
    viewport.width,
    viewport.height,
    contentSize,
  );
}
