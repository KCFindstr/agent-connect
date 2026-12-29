/**
 * Pure frame-pacing & DPR helpers for `CampusEngine` so the 3D Guildhouse stays silky smooth during
 * active interaction while dropping GPU load sharply at idle, when unfocused (e.g. alongside a
 * GPU-heavy game or CUDA workload), or when the window/tab is hidden.
 */
import type { GraphicsQuality } from "../ui/lib/theme";
import { MAX_FRAME_DT_S } from "./constants";

export interface FramePacingState {
  quality: GraphicsQuality;
  documentHidden: boolean;
  /** True when an opaque full-screen UI surface (such as Full-Screen Workbench) completely covers the canvas. */
  occluded?: boolean;
  windowFocused: boolean;
  reduceMotion: boolean;
  /** True while camera is panning/zooming, a drag/brush is active, or FX flights are in motion. */
  activeInteraction: boolean;
  /** True while characters walk, run errands or appear on their own. */
  characterMotion?: boolean;
  /** Tablets and phones have no fan: characters moving on their own do not raise the frame rate there. */
  touchDevice?: boolean;
  /** Text is being typed on a touch device: a room frame must not hold up the next letter. */
  typing?: boolean;
  /** Upper limit chosen in settings. Over 60 it also raises the rate while something moves. */
  fpsCap?: number;
  /** Settings: an unfocused window stops drawing instead of drawing slowly. */
  stopInBackground?: boolean;
}

/** Above any screen's rate, so every animation frame is drawn. */
const EVERY_SCREEN_FRAME = 1000;

/** The "Frame rate at most" choice as a limit. */
export function fpsCapOf(choice: "30" | "60" | "120" | "display"): number {
  return choice === "display" ? EVERY_SCREEN_FRAME : Number(choice);
}

const TYPING_FPS = 8;
/** How long after the last letter the room counts as waiting for the next one. */
export const TYPING_PAUSE_MS = 600;

/**
 * Target render rate (FPS) for the current frame state.
 * `0` means skip rendering completely (true zero-GPU sleep while hidden, occluded, or idle under Reduce Motion).
 */
export function targetFpsFor(state: FramePacingState): number {
  const fps = Math.min(roomFpsFor(state), state.fpsCap ?? 60);
  return state.typing ? Math.min(fps, TYPING_FPS) : fps;
}

function roomFpsFor(state: FramePacingState): number {
  if (state.documentHidden || state.occluded) return 0;
  if (!state.windowFocused && state.stopInBackground) return 0;
  if (state.reduceMotion) {
    if (!state.activeInteraction && !state.characterMotion) return 0;
    return state.quality === "eco" ? 24 : 30;
  }
  if (!state.windowFocused) {
    if (state.quality === "high") return 20;
    if (state.quality === "balanced") return 15;
    return 8;
  }
  if (state.activeInteraction || (state.characterMotion && !state.touchDevice)) {
    return state.quality === "eco" ? 30 : Math.max(60, state.fpsCap ?? 60);
  }
  if (state.quality === "high") return 60;
  if (state.quality === "balanced") return 30;
  return 20;
}

/** Max WebGL pixel ratio for the selected graphics tier (avoids 4K MSAA stalls under contention). */
export function maxPixelRatioFor(quality: GraphicsQuality, deviceDpr: number): number {
  const safeDpr = Number.isFinite(deviceDpr) && deviceDpr > 0 ? deviceDpr : 1;
  switch (quality) {
    case "high":
      return Math.min(safeDpr, 2);
    case "balanced":
      return Math.min(safeDpr, 1.5);
    case "eco":
      return 1;
  }
}

/**
 * Effective WebGL pixel ratio capped for both graphics quality and GPU surface limits so huge
 * ultrawide or 4K/8K windows never exceed the WebGL max texture or renderbuffer dimension.
 */
export function pixelRatioForViewport(
  quality: GraphicsQuality,
  deviceDpr: number,
  viewportWidth: number,
  viewportHeight: number,
  maxSurfaceDim: number,
): number {
  const desired = maxPixelRatioFor(quality, deviceDpr);
  if (!Number.isFinite(maxSurfaceDim) || maxSurfaceDim <= 0) return desired;
  const maxEdge = Math.max(1, viewportWidth, viewportHeight);
  return Math.max(0.25, Math.min(desired, maxSurfaceDim / maxEdge));
}

// Snap deadlines just ahead of a rAF timestamp to that frame, including at 59.94 Hz.
const FRAME_SNAP_MS = 0.75;

export function shouldRenderFrame(
  timeMs: number,
  nextDeadlineMs: number | null,
  targetFps: number,
  dirty: boolean,
): boolean {
  if (targetFps === 0) return dirty;
  return nextDeadlineMs === null || timeMs + FRAME_SNAP_MS >= nextDeadlineMs;
}

/** Advance from the scheduled time so rAF rounding never accumulates across frames. */
export function advanceFrameDeadline(timeMs: number, nextDeadlineMs: number | null, targetFps: number): number | null {
  if (targetFps === 0) return null;
  const interval = 1000 / targetFps;
  if (nextDeadlineMs === null) return timeMs + interval;
  const intervals = Math.floor((timeMs + FRAME_SNAP_MS - nextDeadlineMs) / interval) + 1;
  return nextDeadlineMs + Math.max(1, intervals) * interval;
}

/** Split the elapsed frame time into bounded simulation steps, dropping only time beyond 250 ms. */
export function simulationSteps(elapsedSeconds: number): { elapsed: number; count: number; dt: number } {
  const elapsed = Math.min(0.25, Math.max(0, elapsedSeconds));
  const count = Math.max(1, Math.ceil(elapsed / MAX_FRAME_DT_S));
  return { elapsed, count, dt: elapsed / count };
}
