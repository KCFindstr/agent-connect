/** Bounds for the maximized Inspector split view (conversation stream left, tabs pane right). */

export const INSPECTOR_SPLIT_DIVIDER_PX = 12;
export const INSPECTOR_SPLIT_MIN_CHAT_PX = 360;
export const INSPECTOR_SPLIT_MIN_TABS_PX = 340;

export interface SplitBounds {
  min: number;
  max: number;
}

/**
 * Compute safe min/max widths for the right-hand tabs pane so neither the conversation stream
 * nor the tabs pane collapses or breaks at any viewport width.
 */
export function inspectorSplitBounds(containerWidth: number): SplitBounds {
  const safeWidth = Number.isFinite(containerWidth) && containerWidth > 0 ? Math.floor(containerWidth) : 0;
  const available = Math.max(0, safeWidth - INSPECTOR_SPLIT_DIVIDER_PX);
  if (available <= INSPECTOR_SPLIT_MIN_CHAT_PX + INSPECTOR_SPLIT_MIN_TABS_PX) {
    const balanced = Math.floor(available / 2);
    return { min: balanced, max: balanced };
  }
  return {
    min: INSPECTOR_SPLIT_MIN_TABS_PX,
    max: available - INSPECTOR_SPLIT_MIN_CHAT_PX,
  };
}
