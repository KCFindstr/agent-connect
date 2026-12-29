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
  "diff",
  "changes",
  "project_changes",
  "subagents",
  "seat_profile",
  "seat_treats",
  "activity",
  "roster",
  "dev_log",
  "btw",
] as const;
export type WorkbenchTabKind = (typeof WORKBENCH_TAB_KINDS)[number];

/** Session-only tab kinds: never written to `localStorage`, so a reload never brings back a dead tab. */
export const EPHEMERAL_WORKBENCH_TAB_KINDS: ReadonlySet<WorkbenchTabKind> = new Set<WorkbenchTabKind>(["btw"]);

export function isEphemeralWorkbenchTabKind(kind: WorkbenchTabKind): boolean {
  return EPHEMERAL_WORKBENCH_TAB_KINDS.has(kind);
}

/** Where a `diff` tab's patch comes from: the working tree (by scope), one agent turn, or one commit. */
export type WorkbenchDiffSource =
  | { kind: "worktree"; scope: "combined" | "staged" | "unstaged" }
  | { kind: "turn"; turnId: string }
  | { kind: "commit"; sha: string };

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
  /** Pre-rename path for renamed `diff` tabs so unstage and whole-file lookups cover both paths. */
  oldPath?: string;
  /** Required for `diff` tabs. */
  diffSource?: WorkbenchDiffSource;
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

/** Stable identity of a diff source (`worktree:staged`, `turn:<id>`, `commit:<sha>`). */
export function diffSourceKey(source: WorkbenchDiffSource): string {
  switch (source.kind) {
    case "worktree":
      return `worktree:${source.scope}`;
    case "turn":
      return `turn:${source.turnId}`;
    case "commit":
      return `commit:${source.sha}`;
  }
}

const DIFF_SCOPES: ReadonlySet<string> = new Set(["combined", "staged", "unstaged"]);

function boundedId(value: unknown): string | null {
  return typeof value === "string" && value.length > 0 && value.length <= 160 ? value : null;
}

/** Validates a persisted (untrusted) diff source. */
export function parseDiffSource(raw: unknown): WorkbenchDiffSource | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const record = raw as Record<string, unknown>;
  if (record.kind === "worktree") {
    return typeof record.scope === "string" && DIFF_SCOPES.has(record.scope)
      ? { kind: "worktree", scope: record.scope as "combined" | "staged" | "unstaged" }
      : null;
  }
  if (record.kind === "turn") {
    const turnId = boundedId(record.turnId);
    return turnId ? { kind: "turn", turnId } : null;
  }
  if (record.kind === "commit") {
    const sha = boundedId(record.sha);
    return sha && /^[0-9a-f]{4,64}$/i.test(sha) ? { kind: "commit", sha } : null;
  }
  return null;
}

function fnv1a(text: string, seed: number): string {
  let hash = seed >>> 0;
  for (let i = 0; i < text.length; i += 1) {
    hash ^= text.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193) >>> 0;
  }
  return hash.toString(16).padStart(8, "0");
}

/**
 * Tab id for a diff: one tab per checkout, source and file. Hashed so long paths and commit shas
 * stay within the persisted id bound.
 */
export function diffTabId(tab: Pick<WorkbenchTab, "projectId" | "seatId" | "relPath" | "diffSource">): string {
  const identity = [tab.projectId ?? "", tab.seatId ?? "_root", tab.diffSource ? diffSourceKey(tab.diffSource) : "", tab.relPath ?? ""].join("\u0000");
  return `diff:${fnv1a(identity, 0x811c9dc5)}${fnv1a(identity, 0x050c5d1f)}`;
}
