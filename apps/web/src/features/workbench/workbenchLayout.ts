/**
 * Pure N-column (1..4) layout and geometry solver for the overlaid Guild Workbench.
 * Handles weight normalization, minimum-pane clamping, adjacent-divider resizing,
 * viewport auto-collapse, docked width bounds, and full-screen edge snapping.
 */
import {
  MAX_WORKBENCH_GROUPS,
  SNAP_FULLSCREEN_EDGE_PX,
  WORKBENCH_DEFAULT_DOCKED_WIDTH_PX,
  WORKBENCH_DIVIDER_PX,
  WORKBENCH_MIN_DOCKED_WIDTH_PX,
  WORKBENCH_MIN_PANE_PX,
} from "./workbenchTypes";

export interface PaneLayoutOptions {
  minPanePx?: number;
  dividerPx?: number;
}

export interface VisibleGroupsOptions extends PaneLayoutOptions {
  maxGroups?: number;
}

export interface DockedWidthOptions {
  minWidthPx?: number;
  snapEdgePx?: number;
}

function safeNonNegative(value: number | undefined, fallback: number): number {
  if (typeof value !== "number" || !Number.isFinite(value) || value < 0) return fallback;
  return value;
}

/**
 * Normalize a list of column weights so every weight is strictly positive and their sum is 1.
 * Non-finite or non-positive entries receive the average of valid weights (or 1 when none are valid).
 */
export function normalizeGroupWeights(weights: readonly number[]): number[] {
  const count = weights.length;
  if (count === 0) return [];
  let validSum = 0;
  let validCount = 0;
  for (const w of weights) {
    if (Number.isFinite(w) && w > 0) {
      validSum += w;
      validCount += 1;
    }
  }
  const fallbackWeight = validCount > 0 ? validSum / validCount : 1;
  const sanitized = weights.map((w) => (Number.isFinite(w) && w > 0 ? w : fallbackWeight));
  const total = sanitized.reduce((acc, w) => acc + w, 0);
  if (total <= 0) {
    const equal = 1 / count;
    return sanitized.map(() => equal);
  }
  return sanitized.map((w) => w / total);
}

/**
 * Distribute an integer pixel budget across `n` panes given floating target widths,
 * guaranteeing every pane is an integer >= `minFloor` (when budget permits) and sum === `budget`.
 */
function roundWidthsToBudget(targets: readonly number[], budget: number, minFloor: number): number[] {
  const count = targets.length;
  if (count === 0) return [];
  const floors = targets.map((t) => Math.max(minFloor, Math.floor(t)));
  let remaining = budget - floors.reduce((acc, v) => acc + v, 0);

  if (remaining > 0) {
    const order = targets
      .map((t, index) => ({ index, frac: t - (floors[index] ?? minFloor) }))
      .sort((a, b) => b.frac - a.frac || a.index - b.index);
    for (let i = 0; i < remaining; i += 1) {
      const slot = order[i % count];
      if (slot) {
        const prev = floors[slot.index];
        if (prev !== undefined) floors[slot.index] = prev + 1;
      }
    }
  } else if (remaining < 0) {
    const order = targets
      .map((t, index) => ({ index, excess: (floors[index] ?? minFloor) - t }))
      .sort((a, b) => b.excess - a.excess || a.index - b.index);
    for (let i = 0; i < order.length && remaining < 0; i += 1) {
      const slot = order[i];
      if (slot) {
        const prev = floors[slot.index];
        if (prev !== undefined && prev > minFloor) {
          floors[slot.index] = prev - 1;
          remaining += 1;
        }
      }
    }
  }
  return floors;
}

/**
 * Compute exact integer pixel widths for 1..4 visible columns inside `availableWidthPx`,
 * subtracting `(n - 1) * dividerPx` for dividers and clamping each pane >= `minPanePx`
 * whenever the container can accommodate `n * minPanePx`.
 */
export function computePaneWidthsPx(
  availableWidthPx: number,
  weights: readonly number[],
  options?: PaneLayoutOptions,
): number[] {
  const count = weights.length;
  if (count === 0) return [];
  if (!Number.isFinite(availableWidthPx) || availableWidthPx <= 0) {
    return weights.map(() => 0);
  }

  const minPanePx = Math.round(safeNonNegative(options?.minPanePx, WORKBENCH_MIN_PANE_PX));
  const dividerPx = Math.round(safeNonNegative(options?.dividerPx, WORKBENCH_DIVIDER_PX));
  const totalDividers = Math.max(0, count - 1) * dividerPx;
  const contentWidth = Math.max(0, Math.floor(availableWidthPx) - totalDividers);

  if (count === 1) return [contentWidth];
  if (contentWidth === 0) return weights.map(() => 0);

  // Cramped container: share remaining space evenly so no column collapses to 0 or overflows.
  if (contentWidth <= count * minPanePx) {
    const base = Math.floor(contentWidth / count);
    const remainder = contentWidth - base * count;
    return weights.map((_, index) => base + (index < remainder ? 1 : 0));
  }

  const normalized = normalizeGroupWeights(weights);
  const clamped = new Array<boolean>(count).fill(false);
  const floatWidths = new Array<number>(count).fill(0);
  let remainingWidth = contentWidth;

  // Water-filling loop: lock any pane that falls below minPanePx and redistribute the rest.
  for (let pass = 0; pass < count; pass += 1) {
    let freeWeight = 0;
    for (let i = 0; i < count; i += 1) {
      if (!clamped[i]) freeWeight += normalized[i] ?? 0;
    }
    const passWidth = remainingWidth;
    let newlyClamped = false;
    for (let i = 0; i < count; i += 1) {
      if (clamped[i]) continue;
      const share = freeWeight > 0 ? ((normalized[i] ?? 0) / freeWeight) * passWidth : passWidth;
      if (share < minPanePx) {
        clamped[i] = true;
        floatWidths[i] = minPanePx;
        remainingWidth -= minPanePx;
        newlyClamped = true;
      }
    }
    if (!newlyClamped) {
      for (let i = 0; i < count; i += 1) {
        if (clamped[i]) continue;
        floatWidths[i] = freeWeight > 0 ? ((normalized[i] ?? 0) / freeWeight) * passWidth : passWidth;
      }
      break;
    }
  }

  return roundWidthsToBudget(floatWidths, contentWidth, minPanePx);
}

/**
 * Adjust the seam between `leftIndex` and `leftIndex + 1` by `deltaPx` pixels, clamping both
 * adjacent panes >= `WORKBENCH_MIN_PANE_PX` (or half their combined width if cramped) while
 * leaving all other columns untouched. Returns normalized weights summing to 1.
 */
export function resizeAdjacentGroups(
  weights: readonly number[],
  leftIndex: number,
  deltaPx: number,
  availableWidthPx: number,
  options?: PaneLayoutOptions,
): number[] {
  const count = weights.length;
  if (count === 0) return [];
  if (
    !Number.isInteger(leftIndex) ||
    leftIndex < 0 ||
    leftIndex >= count - 1 ||
    !Number.isFinite(deltaPx) ||
    !Number.isFinite(availableWidthPx) ||
    availableWidthPx <= 0
  ) {
    return normalizeGroupWeights(weights);
  }

  const widths = computePaneWidthsPx(availableWidthPx, weights, options);
  const totalWidth = widths.reduce((acc, w) => acc + w, 0);
  if (totalWidth <= 0) return normalizeGroupWeights(weights);

  const minPanePx = safeNonNegative(options?.minPanePx, WORKBENCH_MIN_PANE_PX);
  const leftWidth = widths[leftIndex] ?? 0;
  const rightWidth = widths[leftIndex + 1] ?? 0;
  const pairTotal = leftWidth + rightWidth;
  if (pairTotal <= 0) return normalizeGroupWeights(weights);

  const effectiveMin = Math.min(minPanePx, pairTotal / 2);
  const nextLeft = Math.min(Math.max(leftWidth + deltaPx, effectiveMin), pairTotal - effectiveMin);
  const nextRight = pairTotal - nextLeft;

  const nextWidths = widths.slice();
  nextWidths[leftIndex] = nextLeft;
  nextWidths[leftIndex + 1] = nextRight;
  return normalizeGroupWeights(nextWidths);
}

/**
 * Determine how many columns (1..min(totalGroups, MAX_WORKBENCH_GROUPS)) can fit simultaneously
 * inside `availableWidthPx` without squeezing any column below `minPanePx`.
 * Auto-collapses visible columns when the viewport narrows without dropping any group's tabs.
 */
export function visibleGroupCountForWidth(
  availableWidthPx: number,
  totalGroups: number,
  options?: VisibleGroupsOptions,
): number {
  const safeTotal = Number.isFinite(totalGroups) ? Math.floor(totalGroups) : 0;
  if (safeTotal <= 0) return 0;

  const maxGroups = Math.max(1, Math.floor(safeNonNegative(options?.maxGroups, MAX_WORKBENCH_GROUPS)));
  const cap = Math.min(safeTotal, maxGroups);
  if (!Number.isFinite(availableWidthPx) || availableWidthPx <= 0) return 1;

  const minPanePx = Math.max(1, safeNonNegative(options?.minPanePx, WORKBENCH_MIN_PANE_PX));
  const dividerPx = safeNonNegative(options?.dividerPx, WORKBENCH_DIVIDER_PX);
  const fit = Math.floor((availableWidthPx + dividerPx) / (minPanePx + dividerPx));
  return Math.max(1, Math.min(cap, fit));
}

/**
 * Select the subset of groups that should be mounted for a given `visibleCount` and optional `soloGroupId`.
 * Always keeps `activeGroupId` visible without dropping tabs from hidden groups.
 */
export function selectVisibleGroups<T extends { id: string }>(
  groups: readonly T[],
  activeGroupId: string | null,
  soloGroupId: string | null,
  visibleCount: number,
): T[] {
  if (groups.length === 0 || visibleCount <= 0) return [];
  if (soloGroupId !== null) {
    const solo = groups.find((group) => group.id === soloGroupId);
    if (solo) return [solo];
  }
  const count = Math.min(groups.length, Math.max(1, Math.floor(visibleCount)));
  if (count >= groups.length) return groups.slice();

  const activeIdx = activeGroupId ? groups.findIndex((group) => group.id === activeGroupId) : 0;
  const resolvedIdx = activeIdx >= 0 ? activeIdx : 0;
  const maxStart = groups.length - count;
  const start = Math.min(Math.max(0, resolvedIdx - Math.floor((count - 1) / 2)), maxStart);
  return groups.slice(start, start + count);
}

/**
 * Returns true when the outer left edge of the docked workbench panel is within the
 * full-screen snap zone (`<= SNAP_FULLSCREEN_EDGE_PX`).
 */
export function shouldSnapToFullscreen(leftEdgePx: number): boolean {
  return Number.isFinite(leftEdgePx) && leftEdgePx <= SNAP_FULLSCREEN_EDGE_PX;
}

/**
 * Clamp the docked overlay width cleanly between `minWidthPx` (default 360px) and
 * `viewportWidthPx - snapEdgePx` (never overflowing `viewportWidthPx`).
 */
export function clampDockedWidthPx(
  desiredWidthPx: number,
  viewportWidthPx: number,
  options?: DockedWidthOptions,
): number {
  const minWidth = Math.round(safeNonNegative(options?.minWidthPx, WORKBENCH_MIN_DOCKED_WIDTH_PX));
  const snapEdge = Math.round(safeNonNegative(options?.snapEdgePx, SNAP_FULLSCREEN_EDGE_PX));

  if (!Number.isFinite(viewportWidthPx) || viewportWidthPx <= 0) {
    const fallbackDesired = Number.isFinite(desiredWidthPx) ? Math.round(desiredWidthPx) : WORKBENCH_DEFAULT_DOCKED_WIDTH_PX;
    return Math.max(minWidth, fallbackDesired);
  }

  const safeViewport = Math.floor(viewportWidthPx);
  const effectiveMin = Math.min(minWidth, safeViewport);
  const effectiveMax = Math.min(safeViewport, Math.max(effectiveMin, safeViewport - snapEdge));
  const target = Number.isFinite(desiredWidthPx) ? Math.round(desiredWidthPx) : WORKBENCH_DEFAULT_DOCKED_WIDTH_PX;
  return Math.min(Math.max(target, effectiveMin), effectiveMax);
}
