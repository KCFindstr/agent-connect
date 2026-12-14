/**
 * Pure data contracts and layout constants for the overlaid N-column Guild Workbench.
 * Shared across the pure layout solver, immutable reducer, uiStore, and React shell.
 */
import type { ProjectId, SeatId } from "@acr/shared-types";

/** Hard cap on side-by-side workbench column groups (users call splitTabRight up to 4 columns). */
export const MAX_WORKBENCH_GROUPS = 4;

/** Minimum horizontal pixel width of a single workbench column pane. */
export const WORKBENCH_MIN_PANE_PX = 300;

/** Width of the seamless 1px hairline seam between adjacent workbench columns. */
export const WORKBENCH_DIVIDER_PX = 1;

/** Left-edge distance (CSS px) within which dragging the docked panel snaps to full-screen. */
export const SNAP_FULLSCREEN_EDGE_PX = 75;

/** Width (CSS px) of the slim right-edge Activity Rail. */
export const WORKBENCH_RAIL_PX = 44;

/** Minimum docked overlay panel width (CSS px). */
export const WORKBENCH_MIN_DOCKED_WIDTH_PX = 360;

/** Default docked overlay panel width (CSS px). */
export const WORKBENCH_DEFAULT_DOCKED_WIDTH_PX = 460;

export const WORKBENCH_MODES = ["closed", "docked", "fullscreen"] as const;
export type WorkbenchMode = (typeof WORKBENCH_MODES)[number];

export const WORKBENCH_TAB_KINDS = [
  "seat_chat",
  "project_talk",
  "whiteboard",
  "artifact",
  "attachment",
  "file",
  "changes",
  "project_changes",
  "subagents",
  "seat_profile",
  "seat_reward",
  "activity",
  "roster",
] as const;
export type WorkbenchTabKind = (typeof WORKBENCH_TAB_KINDS)[number];

export interface WorkbenchTab {
  id: string;
  duplicateOf?: string;
  kind: WorkbenchTabKind;
  title: string;
  seatId?: SeatId;
  childId?: string;
  projectId?: ProjectId;
  artifactId?: string;
  attachmentId?: string;
  attachmentMime?: string;
  attachmentSizeBytes?: number;
  relPath?: string;
  focusLine?: number;
  focusEndLine?: number;
  focusNonce?: number;
  preview?: boolean;
}

export interface WorkbenchGroup {
  id: string;
  tabs: WorkbenchTab[];
  activeTabId: string | null;
  /** Most-recently-used tab activation history within this group (oldest -> newest). */
  tabHistory?: string[];
  weight: number;
}

export interface WorkbenchState {
  mode: WorkbenchMode;
  dockedWidthPx: number;
  groups: WorkbenchGroup[];
  activeGroupId: string | null;
  /** Most-recently-used group activation history (oldest -> newest). */
  groupHistory?: string[];
  soloGroupId: string | null;
}

export type ActiveConversationTarget =
  | { kind: "seat"; seatId: SeatId; childId?: string; projectId?: ProjectId }
  | { kind: "project_talk"; projectId: ProjectId };

export function isWorkbenchMode(value: unknown): value is WorkbenchMode {
  return typeof value === "string" && WORKBENCH_MODES.some((mode) => mode === value);
}

export function isWorkbenchTabKind(value: unknown): value is WorkbenchTabKind {
  return typeof value === "string" && WORKBENCH_TAB_KINDS.some((kind) => kind === value);
}
