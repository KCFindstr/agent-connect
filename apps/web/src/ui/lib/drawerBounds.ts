/**
 * Pure desktop right-drawer width bounds so shrinking or un-fullscreening a window with a wide
 * persisted drawer never pushes the HUD overlay off-screen or leaves the campus unusable.
 */

/** Minimum edge gutter kept beside a modal right drawer. */
export const MODAL_DRAWER_GUTTER_PX = 48;

/** Minimum visible campus + HUD strip preserved beside a non-modal right drawer on desktop. */
export const NON_MODAL_DRAWER_CAMPUS_GUTTER_PX = 320;

export function maxRightDrawerWidth(
  viewportWidth: number,
  maxWidth: number,
  minWidth: number,
  modal: boolean,
): number {
  const safeMin = Number.isFinite(minWidth) && minWidth > 0 ? Math.round(minWidth) : 320;
  const safeMax = Number.isFinite(maxWidth) && maxWidth >= safeMin ? Math.round(maxWidth) : safeMin;
  const safeViewport = Number.isFinite(viewportWidth) && viewportWidth > 0 ? Math.floor(viewportWidth) : safeMin;
  const gutter = modal ? MODAL_DRAWER_GUTTER_PX : NON_MODAL_DRAWER_CAMPUS_GUTTER_PX;
  const available = Math.max(safeMin, safeViewport - gutter);
  const hardMax = Math.max(safeMin, safeViewport - MODAL_DRAWER_GUTTER_PX);
  return Math.min(safeMax, available, hardMax);
}

export function clampRightDrawerWidth(
  desiredWidth: number,
  viewportWidth: number,
  minWidth: number,
  maxWidth: number,
  modal = false,
): number {
  const safeMin = Number.isFinite(minWidth) && minWidth > 0 ? Math.round(minWidth) : 320;
  const effectiveMax = maxRightDrawerWidth(viewportWidth, maxWidth, safeMin, modal);
  const safeDesired = Number.isFinite(desiredWidth) ? Math.round(desiredWidth) : safeMin;
  return Math.min(Math.max(safeDesired, safeMin), Math.max(safeMin, effectiveMax));
}
