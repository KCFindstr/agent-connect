/** Pure shell geometry for the overlaid Guild Workbench: docked panel width, visibility, and HUD inset. */
import {
  WORKBENCH_MIN_DOCKED_WIDTH_PX,
  WORKBENCH_RAIL_PX,
  type WorkbenchState,
} from "./workbenchTypes";

/** Campus strip kept clear beside a docked panel so the HUD never collides with it. */
export const WORKBENCH_CAMPUS_GUTTER_PX = 320;

/** Top band the full-screen workbench leaves for the HUD crest and orb row. */
export const WORKBENCH_FULLSCREEN_TOP_PX = 60;

/** Border drawn around the docked panel (2px a side) that its columns and rail cannot use. */
export const WORKBENCH_PANEL_BORDER_PX = 4;

/** Pixel travel of one arrow-key press on a column divider. */
export const WORKBENCH_DIVIDER_KEY_STEP_PX = 24;

/** Docked column width (rail and border excluded) that fits the window and keeps the campus gutter. */
export function dockedContentWidthPx(dockedWidthPx: number, viewportWidthPx: number): number {
  const room = Math.max(0, viewportWidthPx - WORKBENCH_RAIL_PX - WORKBENCH_PANEL_BORDER_PX);
  const maxContent = Math.max(WORKBENCH_MIN_DOCKED_WIDTH_PX, room - WORKBENCH_CAMPUS_GUTTER_PX);
  const wanted = Number.isFinite(dockedWidthPx) ? dockedWidthPx : WORKBENCH_MIN_DOCKED_WIDTH_PX;
  return Math.min(Math.max(wanted, WORKBENCH_MIN_DOCKED_WIDTH_PX), maxContent, room);
}

/** Total docked panel width: columns, the Activity Rail, and the panel border. */
export function dockedPanelWidthPx(dockedWidthPx: number, viewportWidthPx: number): number {
  return dockedContentWidthPx(dockedWidthPx, viewportWidthPx) + WORKBENCH_RAIL_PX + WORKBENCH_PANEL_BORDER_PX;
}

export interface WorkbenchVisibilityInput {
  workbench: WorkbenchState;
  zenMode: boolean;
  buildModeEnabled: boolean;
}

/** Zen and Build Mode hide the workbench without touching its tabs. */
export function isWorkbenchVisible(ui: WorkbenchVisibilityInput): boolean {
  return ui.workbench.mode !== "closed" && ui.workbench.groups.length > 0 && !ui.zenMode && !ui.buildModeEnabled;
}

/** True while a full-screen workbench completely covers the 3D Guildhouse (so it can sleep at 0 FPS). */
export function isWorkbenchOccluding(ui: WorkbenchVisibilityInput): boolean {
  return isWorkbenchVisible(ui) && ui.workbench.mode === "fullscreen";
}

/** Right inset the campus camera and HUD keep clear: the docked panel only, never the full-screen one. */
export function workbenchRightInsetPx(ui: WorkbenchVisibilityInput, viewportWidthPx: number): number {
  if (!isWorkbenchVisible(ui) || ui.workbench.mode !== "docked") return 0;
  return dockedPanelWidthPx(ui.workbench.dockedWidthPx, viewportWidthPx);
}

/** Natural width needed to show `groupCount` columns side by side. */
export function columnsNeededWidthPx(groupCount: number, minPanePx: number, dividerPx: number): number {
  const count = Math.max(1, Math.floor(groupCount));
  return count * minPanePx + (count - 1) * dividerPx;
}
