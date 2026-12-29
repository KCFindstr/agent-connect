/**
 * UI shell store: which drawers / modals are open, the Inspector selection, Build Mode draft, and
 * ambient presentation (lighting mood + motion override, mirrored onto `<html>` via `ui/lib/theme`).
 */
import type { ApprovalId, CampusSnapshot, HarnessKind, ObjectId, ProjectId, SeatId } from "@acr/shared-types";
import { create } from "zustand";

import { DEFAULT_HOVER_TIP_DELAY_MS, clampHoverTipDelayMs } from "../campus/hoverTiming";
import type { BuildPlacementDraft, BuildPlacementPreview } from "../campus/types";
import {
  btwTabSeatIds,
  buildTab,
  closeAllTabs,
  closeOtherTabs,
  closeTab,
  closeTabsToRight,
  createInitialWorkbenchState,
  duplicateTab,
  focusTab,
  moveTabToGroup,
  openTab,
  pinTab,
  resizeGroups,
  resolveActiveConversationTarget,
  setActiveGroup,
  setDockedWidth,
  setMode,
  splitTabRight,
  switchTabKind,
  toggleSoloGroup,
  withoutEphemeralTabs,
  type OpenWorkbenchTabInput,
  type OpenWorkbenchTabOptions,
} from "../features/workbench/workbenchReducer";
import { isWorkbenchVisible } from "../features/workbench/workbenchChrome";
import { activeWorkbenchTab, closeSeatTabs } from "../features/workbench/workbenchSelectors";
import {
  isEphemeralWorkbenchTabKind,
  isWorkbenchMode,
  isWorkbenchTabKind,
  parseDiffSource,
  MAX_WORKBENCH_GROUPS,
  WORKBENCH_DEFAULT_DOCKED_WIDTH_PX,
  WORKBENCH_MIN_DOCKED_WIDTH_PX,
  type ActiveConversationTarget,
  type WorkbenchGroup,
  type WorkbenchMode,
  type WorkbenchState,
  type WorkbenchTab,
  type WorkbenchTabKind,
} from "../features/workbench/workbenchTypes";
import { prefersReducedMotion } from "../hooks/useReducedMotion";
import type { GraphicsQuality, GuildTheme, LightingMood, MotionPreference } from "../ui/lib/theme";
import {
  DEFAULT_GRAPHICS_QUALITY,
  DEFAULT_GUILD_THEME,
  LIGHTING_MOODS,
  applyGraphicsQuality,
  applyGuildTheme,
  applyLightingMood,
  applyMotionPreference,
  fadeIntoNextMood,
  isGraphicsQuality,
  isGuildTheme,
  moodForTime,
} from "../ui/lib/theme";
import { useActivityStore } from "./activityStore";
import { getDevicePref, onDevicePrefChange } from "./devicePrefs";
import { useChatUnreadStore, visibleDesktopChatThreadKeys } from "./chatUnreadStore";
import { usePocketStore } from "./pocketChatStore";

export const INSPECTOR_TABS = ["chat", "profile", "subagents", "artifacts", "treats"] as const;
export type InspectorTab = (typeof INSPECTOR_TABS)[number];
export type MobileTab = "squad" | "approvals" | "chat" | "campus" | "stats";
export type StatsTab = "quotas" | "usage" | "turns" | "approvals" | "context" | "careers";
/** One page of Settings; the CLI pages carry their harness's name. */
export type SettingsTab =
  | CliSettingsTab
  | "defaults"
  | "teamwork"
  | "quota"
  | "trust"
  | "appearance"
  | "guild"
  | "chat"
  | "code"
  | "sound"
  | "shortcuts"
  | "computer"
  | "companion"
  | "data"
  | "runtime"
  | "developer"
  | "about";
export const CLI_SETTINGS_TABS = ["claude_code", "codex", "acp", "grok"] as const satisfies readonly HarnessKind[];
export type CliSettingsTab = (typeof CLI_SETTINGS_TABS)[number];

/** The page of this CLI, or the first CLI page for one without its own. */
export function cliSettingsTab(harness: HarnessKind | null | undefined): CliSettingsTab {
  return CLI_SETTINGS_TABS.find((tab) => tab === harness) ?? CLI_SETTINGS_TABS[0];
}

/** Layer 2 of the drag guard: an active seat was dropped onto another pod's station or rug. */
export interface SeatMoveRequest {
  seatId: SeatId;
  targetProjectId: ProjectId;
  targetObjectId: ObjectId | null;
}

export { DEFAULT_HOVER_TIP_DELAY_MS };
export const INSPECTOR_MIN_WIDTH_PX = 360;
export const INSPECTOR_DEFAULT_WIDTH_PX = 460;
export const INSPECTOR_MAX_WIDTH_PX = 1100;
export const INSPECTOR_SPLIT_DEFAULT_WIDTH_PX = 520;
export const DEFAULT_INTERFACE_SCALE = 100;
export const INTERFACE_SCALES = [80, 90, 100, 110, 120, 130, 140, 150] as const;
const clampInterfaceScale = (percent: number): number => Math.round(Math.min(Math.max(percent, Math.min(...INTERFACE_SCALES)), Math.max(...INTERFACE_SCALES)));
export const PROJECT_TALK_DRAWER_WIDTH_PX = 480;
/** Single JSON `localStorage` key holding durable UI shell preferences. */
export const UI_STORAGE_KEY = "acr.ui";
/** Dedicated JSON `localStorage` key holding open workbench tabs and split layout across relaunches. */
export const WORKBENCH_STORAGE_KEY = "acr.workbench.v1";

export interface PersistedUi {
  guildTheme: GuildTheme;
  lightingMood: LightingMood;
  /** Follow the clock: the mood changes with the time of day. */
  lightingAuto: boolean;
  reduceMotionOverride: boolean | null;
  graphicsQuality: GraphicsQuality;
  /** When true, plain Enter sends messages; when false, Enter inserts a newline and Ctrl/Cmd+Enter sends. */
  enterToSend: boolean;
  idleWanderingEnabled: boolean;
  showSpeechBubbles: boolean;
  showNameplates: "always" | "hover";
  defaultCharacterClickTab: InspectorTab;
  inspectorWidthPx: number;
  inspectorSplitWidthPx: number;
  workbenchDockedWidthPx: number;
  minimapOpen: boolean;
  hoverTipDelayMs: number;
  /** Size of everything in the window, in percent. */
  interfaceScale: number;
  /**
   * Dev-build-only campus toggle: play a walk animation from the pre-drag spot to the drop point
   * after releasing a dragged character. Always `false` in production builds.
   */
  devWalkOnDrop: boolean;
}

/** Developer toggles exist only in `vite dev` builds and are compiled out of production bundles. */
export const DEV_TOGGLES_ENABLED = import.meta.env.DEV;

export interface UiState extends PersistedUi {
  inspectorOpen: boolean;
  selectedSeatId: SeatId | null;
  selectedChildId: string | null;
  inspectorTab: InspectorTab;
  seatContextMenu: { seatId: SeatId; x: number; y: number } | null;
  projectContextMenu: { projectId: ProjectId; x: number; y: number } | null;
  /** Pending approval the Inspector chat should scroll to / highlight inline (HUD seal, roster, campus). */
  focusedApprovalId: ApprovalId | null;
  /** Monotonic counter bumped on each explicit approval-focus request so repeated clicks re-scroll (P2 #4). */
  focusedApprovalNonce: number;
  /** The turn the Changes tab opens on (from a chat card's Review). */
  focusedTurn: { seatId: SeatId; turnId: string } | null;
  projectTalkPodId: ProjectId | null;
  whiteboardPodId: ProjectId | null;
  /** Highest whiteboard post `seq` the user has seen, per pod (unread badges). */
  whiteboardSeenSeq: Record<ProjectId, number>;
  buildModeEnabled: boolean;
  buildDraft: BuildPlacementDraft | null;
  creativeModeUnlocked: boolean;
  searchOpen: boolean;
  /** Project whose saved actions (the Quest Bell) are open. */
  actionsPodId: ProjectId | null;
  statsOpen: boolean;
  statsTab: StatsTab;
  settingsOpen: boolean;
  settingsTab: SettingsTab;
  /** Opened without naming a page: a phone then starts at the list of pages. */
  settingsListFirst: boolean;
  /** Pending new coding desk / carpet awaiting the Project Setup form (null = closed). */
  projectSetupPreview: BuildPlacementPreview | null;
  /** Stable draft ID retained across repositioning when a founding anchor placement fails (P2 #4). */
  projectFoundingDraftId: string | null;
  projectStorageOpen: boolean;
  projectShowcaseOpen: boolean;
  /** Pod the Project Showcase opens focused on (null = the full showcase overview). */
  projectShowcasePodId: ProjectId | null;
  seatMoveRequest: SeatMoveRequest | null;
  /** Emitted when the cross-pod confirmation modal is cancelled so the campus restores the prior seat. */
  seatMoveCancelled: { seatId: SeatId; nonce: number } | null;
  paletteOpen: boolean;
  quickPromptExpanded: boolean;
  /** Session-only Zen / Cinema HUD mode (never persisted to localStorage). */
  zenMode: boolean;
  /** True when Command Palette opened directly from Zen Mode so the palette still offers "Exit Zen Mode". */
  zenBeforePalette: boolean;
  mobileTab: MobileTab;
  companionUnlocked: boolean;
  /** Manually locked Pocket Companion (tests the unlock flow on any transport). */
  companionLockPreview: boolean;
  /** Overlaid N-column Guild Workbench state (1..4 column groups). */
  workbench: WorkbenchState;
  /**
   * True while the campus shell hosts the Guild Workbench: seat, Project Talk, and Whiteboard openers then
   * land in workbench tabs. The Pocket Companion never hosts it and keeps its own single-purpose surfaces.
   */
  workbenchHosted: boolean;
  /** True while the phone shell is mounted: file viewers then open as a full-screen sheet. */
  pocketHosted: boolean;
  /** Files open in that sheet, newest last: a link inside one opens on top, and Back returns. */
  pocketViewers: readonly WorkbenchTab[];
}

export interface UiActions {
  openInspector: (seatId: SeatId, options?: { childId?: string | null; tab?: InspectorTab; approvalId?: ApprovalId | null; turnId?: string | null }) => void;
  closeInspector: () => void;
  openSeatContextMenu: (seatId: SeatId, x: number, y: number) => void;
  closeSeatContextMenu: () => void;
  openProjectContextMenu: (projectId: ProjectId, x: number, y: number) => void;
  closeProjectContextMenu: () => void;
  clearFocusedApproval: () => void;
  setInspectorTab: (tab: InspectorTab) => void;
  selectChild: (childId: string | null, seatId?: SeatId) => void;
  setInspectorWidth: (px: number) => void;
  setInspectorSplitWidth: (px: number) => void;
  openProjectTalk: (projectId: ProjectId) => void;
  closeProjectTalk: () => void;
  openWhiteboard: (projectId: ProjectId) => void;
  closeWhiteboard: () => void;
  openActivity: () => void;
  openRoster: () => void;
  markWhiteboardSeen: (projectId: ProjectId, seq: number) => void;
  setBuildMode: (enabled: boolean) => void;
  setBuildDraft: (draft: BuildPlacementDraft | null) => void;
  setCreativeModeUnlocked: (unlocked: boolean) => void;
  setSearchOpen: (open: boolean) => void;
  openProjectActions: (projectId: ProjectId) => void;
  closeProjectActions: () => void;
  setStatsOpen: (open: boolean, tab?: StatsTab) => void;
  setSettingsOpen: (open: boolean, tab?: SettingsTab) => void;
  openProjectSetup: (preview: BuildPlacementPreview) => void;
  closeProjectSetup: () => void;
  clearProjectFoundingDraft: () => void;
  setProjectStorageOpen: (open: boolean) => void;
  openProjectShowcase: (projectId?: ProjectId | null) => void;
  closeProjectShowcase: () => void;
  requestSeatMove: (request: SeatMoveRequest | null) => void;
  cancelSeatMove: () => void;
  setPaletteOpen: (open: boolean) => void;
  setQuickPromptExpanded: (expanded: boolean) => void;
  setZenMode: (enabled: boolean) => void;
  toggleZenMode: () => void;
  toggleMinimap: () => void;
  setGuildTheme: (theme: GuildTheme) => void;
  setLightingMood: (mood: LightingMood) => void;
  setLightingAuto: (auto: boolean) => void;
  setReduceMotionOverride: (override: boolean | null) => void;
  setGraphicsQuality: (quality: GraphicsQuality) => void;
  setEnterToSend: (enabled: boolean) => void;
  setIdleWanderingEnabled: (value: PersistedUi["idleWanderingEnabled"]) => void;
  setShowSpeechBubbles: (value: PersistedUi["showSpeechBubbles"]) => void;
  setShowNameplates: (value: PersistedUi["showNameplates"]) => void;
  setHoverTipDelayMs: (ms: number) => void;
  setDefaultCharacterClickTab: (tab: InspectorTab) => void;
  setInterfaceScale: (percent: number) => void;
  setDevWalkOnDrop: (enabled: boolean) => void;
  setMobileTab: (tab: MobileTab) => void;
  dismissShellOverlays: () => void;
  setCompanionUnlocked: (unlocked: boolean) => void;
  setCompanionLockPreview: (locked: boolean) => void;
  openWorkbenchTab: (tab: OpenWorkbenchTabInput, options?: OpenWorkbenchTabOptions) => void;
  switchWorkbenchTabKind: (
    groupId: string,
    tabId: string,
    kind: WorkbenchTabKind,
    options?: { clearChild?: boolean; turnId?: string | null; seatId?: SeatId },
  ) => void;
  duplicateWorkbenchTab: (groupId: string, tabId: string) => void;
  pinWorkbenchTab: (groupId: string, tabId: string) => void;
  focusWorkbenchTab: (groupId: string, tabId: string) => void;
  splitWorkbenchTabRight: (groupId?: string, tabId?: string) => void;
  moveWorkbenchTab: (fromGroupId: string, tabId: string, toGroupId: string, targetIndex?: number) => void;
  closeWorkbenchTab: (groupId: string, tabId: string) => void;
  closeOtherWorkbenchTabs: (groupId: string, tabId: string) => void;
  closeWorkbenchTabsToRight: (groupId: string, tabId: string) => void;
  closeAllWorkbenchTabs: (groupId?: string) => void;
  setWorkbenchHosted: (hosted: boolean) => void;
  setPocketHosted: (hosted: boolean) => void;
  closePocketViewer: () => void;
  setWorkbenchMode: (mode: WorkbenchMode) => void;
  setWorkbenchDockedWidth: (widthPx: number, viewportWidthPx?: number) => void;
  resizeWorkbenchGroups: (leftIndex: number, deltaPx: number, availableWidthPx: number) => void;
  toggleWorkbenchSoloGroup: (groupId?: string) => void;
  setActiveWorkbenchGroup: (groupId: string) => void;
  pruneWorkbenchForSnapshot: (snapshot: CampusSnapshot) => void;
  getActiveConversationTarget: () => ActiveConversationTarget | null;
}

export type UiStore = UiState & UiActions;

const moodNow = (): LightingMood => moodForTime(new Date(), getDevicePref("appearance.moodHours"));

function isLightingMood(value: unknown): value is LightingMood {
  return typeof value === "string" && (LIGHTING_MOODS as readonly string[]).includes(value);
}

function defaultPersistedUi(): PersistedUi {
  return {
    guildTheme: DEFAULT_GUILD_THEME,
    lightingMood: moodNow(),
    lightingAuto: true,
    reduceMotionOverride: null,
    graphicsQuality: DEFAULT_GRAPHICS_QUALITY,
    enterToSend: true,
    idleWanderingEnabled: true,
    showSpeechBubbles: true,
    showNameplates: "always",
    defaultCharacterClickTab: "chat",
    inspectorWidthPx: INSPECTOR_DEFAULT_WIDTH_PX,
    inspectorSplitWidthPx: INSPECTOR_SPLIT_DEFAULT_WIDTH_PX,
    workbenchDockedWidthPx: WORKBENCH_DEFAULT_DOCKED_WIDTH_PX,
    minimapOpen: false,
    hoverTipDelayMs: DEFAULT_HOVER_TIP_DELAY_MS,
    interfaceScale: DEFAULT_INTERFACE_SCALE,
    devWalkOnDrop: false,
  };
}

export function parsePersistedUi(raw: string | null): PersistedUi {
  const fallback = defaultPersistedUi();
  if (!raw) return fallback;
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return fallback;
    const record = parsed as Partial<Record<keyof PersistedUi, unknown>>;
    const own = <K extends keyof PersistedUi>(key: K): unknown => (Object.hasOwn(record, key) ? record[key] : undefined);
    const rawTheme = own("guildTheme");
    const rawMood = own("lightingMood");
    const rawAuto = own("lightingAuto");
    const rawMotion = own("reduceMotionOverride");
    const rawGraphics = own("graphicsQuality");
    const rawEnterToSend = own("enterToSend");
    const rawIdle = own("idleWanderingEnabled");
    const rawBubbles = own("showSpeechBubbles");
    const rawNameplates = own("showNameplates");
    const rawCharacterClickTab = own("defaultCharacterClickTab");
    const rawWidth = own("inspectorWidthPx");
    const rawSplitWidth = own("inspectorSplitWidthPx");
    const rawWorkbenchWidth = own("workbenchDockedWidthPx");
    const rawMinimap = own("minimapOpen");
    const rawHover = own("hoverTipDelayMs");
    const rawScale = own("interfaceScale");
    const rawDevWalk = own("devWalkOnDrop");
    return {
      guildTheme: isGuildTheme(rawTheme) ? rawTheme : fallback.guildTheme,
      lightingAuto: typeof rawAuto === "boolean" ? rawAuto : fallback.lightingAuto,
      lightingMood: rawAuto !== false ? fallback.lightingMood : isLightingMood(rawMood) ? rawMood : fallback.lightingMood,
      reduceMotionOverride: typeof rawMotion === "boolean" ? rawMotion : null,
      graphicsQuality: isGraphicsQuality(rawGraphics) ? rawGraphics : fallback.graphicsQuality,
      enterToSend: typeof rawEnterToSend === "boolean" ? rawEnterToSend : fallback.enterToSend,
      idleWanderingEnabled: typeof rawIdle === "boolean" ? rawIdle : fallback.idleWanderingEnabled,
      showSpeechBubbles: typeof rawBubbles === "boolean" ? rawBubbles : fallback.showSpeechBubbles,
      showNameplates: rawNameplates === "hover" ? "hover" : fallback.showNameplates,
      defaultCharacterClickTab: INSPECTOR_TABS.find((tab) => tab === rawCharacterClickTab) ?? fallback.defaultCharacterClickTab,
      inspectorWidthPx: typeof rawWidth === "number" && Number.isFinite(rawWidth) ? rawWidth : fallback.inspectorWidthPx,
      inspectorSplitWidthPx:
        typeof rawSplitWidth === "number" && Number.isFinite(rawSplitWidth) && rawSplitWidth > 0
          ? rawSplitWidth
          : fallback.inspectorSplitWidthPx,
      workbenchDockedWidthPx:
        typeof rawWorkbenchWidth === "number" && Number.isFinite(rawWorkbenchWidth) && rawWorkbenchWidth >= WORKBENCH_MIN_DOCKED_WIDTH_PX
          ? Math.round(rawWorkbenchWidth)
          : fallback.workbenchDockedWidthPx,
      minimapOpen: rawMinimap === true,
      hoverTipDelayMs: typeof rawHover === "number" && Number.isFinite(rawHover) ? clampHoverTipDelayMs(rawHover) : fallback.hoverTipDelayMs,
      interfaceScale: typeof rawScale === "number" && Number.isFinite(rawScale) ? clampInterfaceScale(rawScale) : fallback.interfaceScale,
      devWalkOnDrop: DEV_TOGGLES_ENABLED && rawDevWalk === true,
    };
  } catch {
    return fallback;
  }
}

export function loadPersistedUi(): PersistedUi {
  try {
    if (typeof window === "undefined") return defaultPersistedUi();
    return parsePersistedUi(window.localStorage.getItem(UI_STORAGE_KEY));
  } catch {
    return defaultPersistedUi();
  }
}

function savePersistedUi(state: PersistedUi): void {
  try {
    if (typeof window === "undefined") return;
    const payload: PersistedUi & { v: 1 } = {
      v: 1,
      guildTheme: state.guildTheme,
      lightingMood: state.lightingMood,
      lightingAuto: state.lightingAuto,
      reduceMotionOverride: state.reduceMotionOverride,
      graphicsQuality: state.graphicsQuality,
      enterToSend: state.enterToSend,
      idleWanderingEnabled: state.idleWanderingEnabled,
      showSpeechBubbles: state.showSpeechBubbles,
      showNameplates: state.showNameplates,
      defaultCharacterClickTab: state.defaultCharacterClickTab,
      inspectorWidthPx: state.inspectorWidthPx,
      inspectorSplitWidthPx: state.inspectorSplitWidthPx,
      workbenchDockedWidthPx: state.workbenchDockedWidthPx,
      minimapOpen: state.minimapOpen,
      hoverTipDelayMs: state.hoverTipDelayMs,
      interfaceScale: state.interfaceScale,
      devWalkOnDrop: state.devWalkOnDrop,
    };
    window.localStorage.setItem(UI_STORAGE_KEY, JSON.stringify(payload));
  } catch {
    // Storage unavailable or write-denied: keep session-only preferences in memory.
  }
}

const MAX_PERSISTED_TABS_PER_GROUP = 24;

function boundedOptStr(value: unknown, max = 256): string | undefined {
  return typeof value === "string" && value.length > 0 && value.length <= max ? value : undefined;
}

function sanitizePersistedTab(raw: unknown): WorkbenchTab | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const record = raw as Record<string, unknown>;
  const id = boundedOptStr(record.id, 160);
  const kind = record.kind;
  const title = typeof record.title === "string" && record.title.length <= 200 ? record.title : "";
  // Session-only tabs (`/btw`) are never restored, even from storage written by another build.
  if (!id || !isWorkbenchTabKind(kind) || isEphemeralWorkbenchTabKind(kind)) return null;
  const seatId = boundedOptStr(record.seatId, 160);
  const childId = boundedOptStr(record.childId, 160);
  const projectId = boundedOptStr(record.projectId, 160);
  const artifactId = boundedOptStr(record.artifactId, 160);
  const attachmentId = boundedOptStr(record.attachmentId, 160);
  const attachmentMime = boundedOptStr(record.attachmentMime, 128);
  const attachmentSizeBytes =
    typeof record.attachmentSizeBytes === "number" && Number.isFinite(record.attachmentSizeBytes) && record.attachmentSizeBytes >= 0
      ? Math.floor(record.attachmentSizeBytes)
      : undefined;
  const relPath = boundedOptStr(record.relPath, 512);
  const oldPath = boundedOptStr(record.oldPath, 512);
  const duplicateOf = boundedOptStr(record.duplicateOf, 160);
  if (
    (kind === "seat_chat" || kind === "seat_profile" || kind === "seat_treats" || kind === "changes" || kind === "subagents") &&
    !seatId
  ) {
    return null;
  }
  if ((kind === "project_talk" || kind === "whiteboard" || kind === "project_changes") && !projectId) return null;
  if (kind === "artifact" && !artifactId) return null;
  if (kind === "attachment" && !attachmentId) return null;
  if (kind === "file" && !relPath) return null;
  const diffSource = kind === "diff" ? parseDiffSource(record.diffSource) : null;
  if (kind === "diff" && (!relPath || !projectId || !diffSource || (diffSource.kind === "turn" && !seatId))) return null;
  const focusLine = typeof record.focusLine === "number" && Number.isFinite(record.focusLine) && record.focusLine >= 1 ? Math.floor(record.focusLine) : undefined;
  const focusEndLine = typeof record.focusEndLine === "number" && Number.isFinite(record.focusEndLine) && record.focusEndLine >= 1 ? Math.floor(record.focusEndLine) : undefined;
  return {
    id,
    kind,
    title: title || id,
    ...(duplicateOf ? { duplicateOf } : {}),
    ...(seatId ? { seatId } : {}),
    ...(childId ? { childId } : {}),
    ...(projectId ? { projectId } : {}),
    ...(artifactId ? { artifactId } : {}),
    ...(attachmentId ? { attachmentId } : {}),
    ...(attachmentMime ? { attachmentMime } : {}),
    ...(attachmentSizeBytes !== undefined ? { attachmentSizeBytes } : {}),
    ...(relPath ? { relPath } : {}),
    ...(kind === "diff" && oldPath ? { oldPath } : {}),
    ...(diffSource ? { diffSource } : {}),
    ...(focusLine !== undefined ? { focusLine } : {}),
    ...(focusEndLine !== undefined ? { focusEndLine } : {}),
    ...(record.preview === true ? { preview: true } : {}),
  };
}

export function parsePersistedWorkbench(raw: string | null, dockedWidthPx: number): WorkbenchState {
  const fallback = createInitialWorkbenchState(dockedWidthPx);
  if (!raw) return fallback;
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return fallback;
    const record = parsed as Record<string, unknown>;
    const rawGroups = Array.isArray(record.groups) ? record.groups : [];
    const seenGroupIds = new Set<string>();
    const seenTabIds = new Set<string>();
    const groups: WorkbenchGroup[] = [];
    for (const rawGroup of rawGroups.slice(0, MAX_WORKBENCH_GROUPS)) {
      if (!rawGroup || typeof rawGroup !== "object" || Array.isArray(rawGroup)) continue;
      const g = rawGroup as Record<string, unknown>;
      const groupId = boundedOptStr(g.id, 120);
      if (!groupId || seenGroupIds.has(groupId)) continue;
      const rawTabs = Array.isArray(g.tabs) ? g.tabs : [];
      const tabs: WorkbenchTab[] = [];
      for (const rawTab of rawTabs.slice(0, MAX_PERSISTED_TABS_PER_GROUP)) {
        const tab = sanitizePersistedTab(rawTab);
        if (!tab || seenTabIds.has(tab.id)) continue;
        seenTabIds.add(tab.id);
        tabs.push(tab);
      }
      if (tabs.length === 0) continue;
      seenGroupIds.add(groupId);
      const rawActive = boundedOptStr(g.activeTabId, 160);
      const activeTabId = rawActive && tabs.some((tab) => tab.id === rawActive) ? rawActive : tabs[0]!.id;
      const rawTabHistory = Array.isArray(g.tabHistory) ? g.tabHistory : [];
      const tabIds = new Set(tabs.map((tab) => tab.id));
      const tabHistory: string[] = [];
      const seenHistory = new Set<string>();
      for (const entry of rawTabHistory.slice(-MAX_PERSISTED_TABS_PER_GROUP)) {
        const id = boundedOptStr(entry, 160);
        if (!id || !tabIds.has(id) || seenHistory.has(id)) continue;
        seenHistory.add(id);
        tabHistory.push(id);
      }
      if (!seenHistory.has(activeTabId)) tabHistory.push(activeTabId);
      const weight = typeof g.weight === "number" && Number.isFinite(g.weight) && g.weight > 0 ? g.weight : 1;
      groups.push({ id: groupId, tabs, activeTabId, tabHistory, weight });
    }
    if (groups.length === 0) return fallback;
    const mode: WorkbenchMode = isWorkbenchMode(record.mode) ? record.mode : "docked";
    const rawActiveGroup = boundedOptStr(record.activeGroupId, 120);
    const activeGroupId = rawActiveGroup && groups.some((g) => g.id === rawActiveGroup) ? rawActiveGroup : groups[0]!.id;
    const rawGroupHistory = Array.isArray(record.groupHistory) ? record.groupHistory : [];
    const groupIds = new Set(groups.map((g) => g.id));
    const groupHistory: string[] = [];
    const seenGroupHistory = new Set<string>();
    for (const entry of rawGroupHistory.slice(-MAX_WORKBENCH_GROUPS)) {
      const id = boundedOptStr(entry, 120);
      if (!id || !groupIds.has(id) || seenGroupHistory.has(id)) continue;
      seenGroupHistory.add(id);
      groupHistory.push(id);
    }
    if (!seenGroupHistory.has(activeGroupId)) groupHistory.push(activeGroupId);
    const rawSoloGroup = boundedOptStr(record.soloGroupId, 120);
    const soloGroupId = rawSoloGroup && groups.some((g) => g.id === rawSoloGroup) ? rawSoloGroup : null;
    return {
      mode,
      dockedWidthPx: fallback.dockedWidthPx,
      groups,
      activeGroupId,
      groupHistory,
      soloGroupId,
    };
  } catch {
    return fallback;
  }
}

export function loadPersistedWorkbench(dockedWidthPx: number): WorkbenchState {
  try {
    if (typeof window === "undefined") return createInitialWorkbenchState(dockedWidthPx);
    return parsePersistedWorkbench(window.localStorage.getItem(WORKBENCH_STORAGE_KEY), dockedWidthPx);
  } catch {
    return createInitialWorkbenchState(dockedWidthPx);
  }
}

function savePersistedWorkbench(live: WorkbenchState): void {
  try {
    if (typeof window === "undefined") return;
    const workbench = withoutEphemeralTabs(live);
    const payload = {
      mode: workbench.mode,
      groups: workbench.groups.map((group) => ({
        id: group.id,
        activeTabId: group.activeTabId,
        ...(group.tabHistory && group.tabHistory.length > 0 ? { tabHistory: group.tabHistory } : {}),
        weight: group.weight,
        tabs: group.tabs.map((tab) => ({
          id: tab.id,
          kind: tab.kind,
          title: tab.title,
          ...(tab.duplicateOf ? { duplicateOf: tab.duplicateOf } : {}),
          ...(tab.seatId ? { seatId: tab.seatId } : {}),
          ...(tab.childId ? { childId: tab.childId } : {}),
          ...(tab.projectId ? { projectId: tab.projectId } : {}),
          ...(tab.artifactId ? { artifactId: tab.artifactId } : {}),
          ...(tab.attachmentId ? { attachmentId: tab.attachmentId } : {}),
          ...(tab.attachmentMime ? { attachmentMime: tab.attachmentMime } : {}),
          ...(tab.attachmentSizeBytes !== undefined ? { attachmentSizeBytes: tab.attachmentSizeBytes } : {}),
          ...(tab.relPath ? { relPath: tab.relPath } : {}),
          ...(tab.oldPath ? { oldPath: tab.oldPath } : {}),
          ...(tab.diffSource ? { diffSource: tab.diffSource } : {}),
          ...(tab.focusLine !== undefined ? { focusLine: tab.focusLine } : {}),
          ...(tab.focusEndLine !== undefined ? { focusEndLine: tab.focusEndLine } : {}),
          ...(tab.preview === true ? { preview: true } : {}),
        })),
      })),
      activeGroupId: workbench.activeGroupId,
      ...(workbench.groupHistory && workbench.groupHistory.length > 0 ? { groupHistory: workbench.groupHistory } : {}),
      soloGroupId: workbench.soloGroupId,
    };
    window.localStorage.setItem(WORKBENCH_STORAGE_KEY, JSON.stringify(payload));
  } catch {
    // Storage unavailable or write-denied: keep workbench state in memory.
  }
}

function pruneWorkbenchBySnapshot(workbench: WorkbenchState, snapshot: CampusSnapshot): WorkbenchState {
  if (workbench.groups.length === 0) return workbench;
  const activeSeatIds = new Set(snapshot.seats.filter((seat) => seat.lifecycleState !== "retired").map((seat) => seat.seatId));
  const projectIds = new Set(snapshot.projects.map((pod) => pod.id));
  let changed = false;
  const nextGroups: WorkbenchGroup[] = [];
  for (const group of workbench.groups) {
    const nextTabs = group.tabs.filter((tab) => {
      if (tab.seatId && !activeSeatIds.has(tab.seatId)) return false;
      if (tab.projectId && !projectIds.has(tab.projectId)) return false;
      return true;
    });
    if (nextTabs.length !== group.tabs.length) changed = true;
    if (nextTabs.length === 0) {
      changed = true;
      continue;
    }
    const liveTabIds = new Set(nextTabs.map((tab) => tab.id));
    const prunedHistory = (group.tabHistory ?? []).filter((id) => liveTabIds.has(id));
    const historyFallback = prunedHistory.length > 0 ? prunedHistory[prunedHistory.length - 1] : undefined;
    const activeTabId =
      group.activeTabId && liveTabIds.has(group.activeTabId)
        ? group.activeTabId
        : (historyFallback ?? nextTabs[0]!.id);
    if (activeTabId !== group.activeTabId) changed = true;
    const nextHistory = prunedHistory.filter((id) => id !== activeTabId);
    nextHistory.push(activeTabId);
    nextGroups.push(
      nextTabs.length === group.tabs.length && activeTabId === group.activeTabId
        ? group
        : { ...group, tabs: nextTabs, activeTabId, tabHistory: nextHistory },
    );
  }
  if (!changed) return workbench;
  if (nextGroups.length === 0) {
    return { ...workbench, mode: "closed", groups: [], activeGroupId: null, groupHistory: [], soloGroupId: null };
  }
  const liveGroupIds = new Set(nextGroups.map((g) => g.id));
  const prunedGroupHistory = (workbench.groupHistory ?? []).filter((id) => liveGroupIds.has(id));
  const groupHistoryFallback = prunedGroupHistory.length > 0 ? prunedGroupHistory[prunedGroupHistory.length - 1] : undefined;
  const activeGroupId =
    workbench.activeGroupId && liveGroupIds.has(workbench.activeGroupId)
      ? workbench.activeGroupId
      : (groupHistoryFallback ?? nextGroups[0]!.id);
  const nextGroupHistory = prunedGroupHistory.filter((id) => id !== activeGroupId);
  nextGroupHistory.push(activeGroupId);
  const soloGroupId =
    workbench.soloGroupId && liveGroupIds.has(workbench.soloGroupId)
      ? workbench.soloGroupId
      : null;
  return { ...workbench, groups: nextGroups, activeGroupId, groupHistory: nextGroupHistory, soloGroupId };
}

export function motionPreferenceOf(override: boolean | null): MotionPreference {
  if (override === null) return "system";
  return override ? "reduce" : "full";
}

/**
 * Shared mutually exclusive modal/overlay reset so no two competing shell overlays can ever coexist.
 * Preserves `buildModeEnabled` only for modals launched inside Build Mode (`openProjectSetup`,
 * `setProjectStorageOpen`); every standalone shell mode/modal uses `SHELL_ALL_RESET`.
 */
const SHELL_MODAL_RESET = {
  seatContextMenu: null,
  projectContextMenu: null,
  zenMode: false,
  zenBeforePalette: false,
  paletteOpen: false,
  searchOpen: false,
  actionsPodId: null,
  statsOpen: false,
  settingsOpen: false,
  whiteboardPodId: null,
  projectShowcaseOpen: false,
  projectShowcasePodId: null,
  projectStorageOpen: false,
  projectSetupPreview: null,
} as const;

const SHELL_DRAWER_RESET = {
  inspectorOpen: false,
  focusedApprovalId: null,
  projectTalkPodId: null,
} as const;

const NO_VIEWERS: readonly WorkbenchTab[] = [];

const SHELL_ALL_RESET = {
  ...SHELL_MODAL_RESET,
  ...SHELL_DRAWER_RESET,
  buildModeEnabled: false,
  buildDraft: null,
  pocketViewers: NO_VIEWERS,
} as const;

/** Tabs that show one file, which the phone stacks as viewer sheets. */
const VIEWER_TAB_KINDS: ReadonlySet<WorkbenchTabKind> = new Set<WorkbenchTabKind>(["file", "artifact", "attachment", "diff"]);

/** An agent's own sections, which the phone shows one at a time in a sheet. */
const SECTION_TAB_KINDS: ReadonlySet<WorkbenchTabKind> = new Set<WorkbenchTabKind>(["seat_profile", "subagents", "changes", "seat_treats"]);

/** Inspector sections map one-to-one onto seat-scoped workbench tab kinds. */
export const INSPECTOR_TAB_KIND = {
  chat: "seat_chat",
  profile: "seat_profile",
  subagents: "subagents",
  artifacts: "changes",
  treats: "seat_treats",
} as const satisfies Readonly<Record<InspectorTab, WorkbenchTabKind>>;

const persisted = loadPersistedUi();
applyGuildTheme(persisted.guildTheme);
applyLightingMood(persisted.lightingMood);
applyMotionPreference(motionPreferenceOf(persisted.reduceMotionOverride));
applyGraphicsQuality(persisted.graphicsQuality);

type BtwCloseGuard = (seatIds: readonly SeatId[], close: () => void) => void;
let guardBtwClose: BtwCloseGuard = (_seatIds, close) => close();

/** Asked before the user closes the last `/btw` tab of these seats. */
export function setBtwCloseGuard(guard: BtwCloseGuard): void {
  guardBtwClose = guard;
}

export const useUiStore = create<UiStore>()((set, get) => {
  const setPersisted = (patch: Partial<PersistedUi>): void => {
    set(patch);
    savePersistedUi(get());
  };
  /** The phone has no tabs: a conversation shows in its Chat tab, a file or an agent's section in a sheet. */
  const openOnPhone = (tab: OpenWorkbenchTabInput): void => {
    const { seatId, childId, projectId } = tab;
    if (tab.kind === "seat_chat" || tab.kind === "project_talk") {
      if (tab.kind === "project_talk" && projectId) usePocketStore.getState().setChatTarget({ kind: "pod", projectId });
      if (tab.kind === "seat_chat" && seatId) usePocketStore.getState().setChatTarget(childId ? { kind: "child", seatId, childId } : { kind: "seat", seatId });
      set({ ...SHELL_ALL_RESET, mobileTab: "chat" });
      return;
    }
    const section = SECTION_TAB_KINDS.has(tab.kind);
    if (!section && !VIEWER_TAB_KINDS.has(tab.kind)) return;
    const viewer = buildTab(tab, false);
    set((state) => ({
      pocketViewers: [...state.pocketViewers.filter((open) => open.id !== viewer.id && !(section && SECTION_TAB_KINDS.has(open.kind))), viewer],
    }));
  };
  /** Closes tabs for the user, who is asked first when that ends a side chat. */
  const closeTabs = (closeIn: (workbench: WorkbenchState) => WorkbenchState): void => {
    const close = (): void =>
      set((state) => {
        const next = closeIn(state.workbench);
        return next === state.workbench ? {} : { workbench: next };
      });
    const { workbench } = get();
    const kept = btwTabSeatIds(closeIn(workbench));
    const ending = [...btwTabSeatIds(workbench)].filter((seatId) => !kept.has(seatId));
    if (ending.length > 0) guardBtwClose(ending, close);
    else close();
  };
  return {
  ...persisted,
  inspectorOpen: false,
  selectedSeatId: null,
  selectedChildId: null,
  inspectorTab: "chat",
  seatContextMenu: null,
  projectContextMenu: null,
  focusedApprovalId: null,
  focusedApprovalNonce: 0,
  focusedTurn: null,
  projectTalkPodId: null,
  whiteboardPodId: null,
  whiteboardSeenSeq: {},
  buildModeEnabled: false,
  buildDraft: null,
  creativeModeUnlocked: false,
  searchOpen: false,
  actionsPodId: null,
  statsOpen: false,
  statsTab: "quotas",
  settingsOpen: false,
  settingsTab: CLI_SETTINGS_TABS[0],
  settingsListFirst: false,
  projectSetupPreview: null,
  projectFoundingDraftId: null,
  projectStorageOpen: false,
  projectShowcaseOpen: false,
  projectShowcasePodId: null,
  seatMoveRequest: null,
  seatMoveCancelled: null,
  paletteOpen: false,
  quickPromptExpanded: false,
  zenMode: false,
  zenBeforePalette: false,
  mobileTab: "squad",
  companionUnlocked: false,
  companionLockPreview: false,
  workbench: loadPersistedWorkbench(persisted.workbenchDockedWidthPx),
  workbenchHosted: false,
  pocketHosted: false,
  pocketViewers: NO_VIEWERS,

  openInspector: (seatId, options = {}) => {
    if (get().pocketHosted) {
      const childId = options.childId ?? null;
      openOnPhone({ kind: INSPECTOR_TAB_KIND[options.tab ?? "chat"], seatId, ...(childId !== null ? { childId } : {}), title: seatId });
      set((state) => ({
        selectedSeatId: seatId,
        selectedChildId: childId,
        focusedApprovalId: options.approvalId ?? null,
        focusedApprovalNonce: state.focusedApprovalNonce + (options.approvalId ? 1 : 0),
        focusedTurn: options.turnId ? { seatId, turnId: options.turnId } : null,
      }));
      return;
    }
    set((state) => {
      const selection = {
        selectedSeatId: seatId,
        selectedChildId: options.childId === undefined ? (state.selectedSeatId === seatId ? state.selectedChildId : null) : options.childId,
        focusedApprovalId: options.approvalId ?? null,
        focusedApprovalNonce: options.approvalId ? state.focusedApprovalNonce + 1 : state.focusedApprovalNonce,
        focusedTurn: options.turnId ? { seatId, turnId: options.turnId } : null,
      };
      const tab = options.tab ?? state.defaultCharacterClickTab;
      if (state.workbenchHosted) {
        const tabChildId = selection.selectedChildId;
        // A plain campus or pill click previews (regardless of default tab); explicit tab, approval, turn, or subagent pins.
        const preview = options.tab === undefined && !options.approvalId && !options.turnId && tabChildId === null;
        return {
          ...SHELL_ALL_RESET,
          ...selection,
          workbench: openTab(
            state.workbench,
            {
              kind: INSPECTOR_TAB_KIND[tab],
              seatId,
              ...(tabChildId !== null ? { childId: tabChildId } : {}),
              title: seatId,
            },
            { preview },
          ),
        };
      }
      return {
        ...SHELL_ALL_RESET,
        ...selection,
        inspectorOpen: true,
        inspectorTab: tab,
      };
    });
  },
  closeInspector: () =>
    set((state) => {
      if (state.pocketHosted) return { pocketViewers: NO_VIEWERS, focusedApprovalId: null };
      if (!state.workbenchHosted) return { inspectorOpen: false, focusedApprovalId: null };
      const next = state.selectedSeatId === null ? state.workbench : closeSeatTabs(state.workbench, state.selectedSeatId);
      return { workbench: next, focusedApprovalId: null };
    }),
  openSeatContextMenu: (seatId, x, y) => set({ seatContextMenu: { seatId, x, y }, projectContextMenu: null }),
  closeSeatContextMenu: () => set({ seatContextMenu: null }),
  openProjectContextMenu: (projectId, x, y) => set({ projectContextMenu: { projectId, x, y }, seatContextMenu: null }),
  closeProjectContextMenu: () => set({ projectContextMenu: null }),
  clearFocusedApproval: () => set({ focusedApprovalId: null }),
  setInspectorTab: (tab) => set({ inspectorTab: tab, focusedApprovalId: null }),
  selectChild: (childId, targetSeatId) => {
    const phoneSeatId = targetSeatId ?? get().selectedSeatId;
    if (get().pocketHosted && phoneSeatId !== null) {
      get().openInspector(phoneSeatId, { childId, tab: "chat" });
      return;
    }
    set((state) => {
      const seatId = targetSeatId ?? state.selectedSeatId;
      if (!state.workbenchHosted || seatId === null) {
        return { selectedChildId: childId, inspectorTab: "chat", focusedApprovalId: null };
      }
      const workbench = openTab(
        state.workbench,
        { kind: "seat_chat", seatId, ...(childId !== null ? { childId } : {}), title: seatId },
        { preview: false },
      );
      return { selectedSeatId: seatId, selectedChildId: childId, inspectorTab: "chat", focusedApprovalId: null, workbench };
    });
  },
  setDefaultCharacterClickTab: (tab) => setPersisted({ defaultCharacterClickTab: tab }),
  setInspectorWidth: (px) => setPersisted({ inspectorWidthPx: Math.round(px) }),
  setInspectorSplitWidth: (px) => setPersisted({ inspectorSplitWidthPx: Math.round(px) }),
  // One right-hand drawer at a time: Project Talk, Inspector, and Activity replace each other (and exit Build Mode).
  openProjectTalk: (projectId) => {
    set((state) =>
      state.workbenchHosted
        ? {
            ...SHELL_ALL_RESET,
            workbench: openTab(state.workbench, { kind: "project_talk", projectId, title: projectId }, { preview: false }),
          }
        : { ...SHELL_ALL_RESET, projectTalkPodId: projectId },
    );
  },
  closeProjectTalk: () => set({ projectTalkPodId: null }),
  openWhiteboard: (projectId) => {
    set((state) =>
      state.workbenchHosted
        ? {
            ...SHELL_ALL_RESET,
            workbench: openTab(state.workbench, { kind: "whiteboard", projectId, title: projectId }, { preview: false }),
          }
        : { ...SHELL_ALL_RESET, whiteboardPodId: projectId },
    );
  },
  closeWhiteboard: () => set({ whiteboardPodId: null }),
  openActivity: () => {
    set((state) => ({
      ...SHELL_ALL_RESET,
      workbench: openTab(state.workbench, { kind: "activity", title: "Activity" }, { preview: false }),
    }));
    useActivityStore.getState().markRead();
  },
  openRoster: () => {
    set((state) => ({
      ...SHELL_ALL_RESET,
      workbench: openTab(state.workbench, { kind: "roster", title: "Companion Roster" }, { preview: false }),
    }));
  },
  markWhiteboardSeen: (projectId, seq) =>
    set((state) =>
      (state.whiteboardSeenSeq[projectId] ?? 0) >= seq ? {} : { whiteboardSeenSeq: { ...state.whiteboardSeenSeq, [projectId]: seq } },
    ),
  setBuildMode: (enabled) => {
    if (enabled) {
      set({ ...SHELL_ALL_RESET, buildModeEnabled: true });
      return;
    }
    set({ buildModeEnabled: false, buildDraft: null });
  },
  setBuildDraft: (draft) => set({ buildDraft: draft }),
  setCreativeModeUnlocked: (unlocked) => set({ creativeModeUnlocked: unlocked }),
  setSearchOpen: (open) => {
    if (open) {
      set({ ...SHELL_ALL_RESET, searchOpen: true });
      return;
    }
    set({ searchOpen: false });
  },
  openProjectActions: (projectId) => {
    set({ ...SHELL_ALL_RESET, actionsPodId: projectId });
  },
  closeProjectActions: () => set({ actionsPodId: null }),
  setStatsOpen: (open, tab) => {
    if (open) {
      set((state) => ({
        ...SHELL_ALL_RESET,
        statsOpen: true,
        statsTab: tab ?? state.statsTab,
      }));
      return;
    }
    set((state) => ({ statsOpen: false, statsTab: tab ?? state.statsTab }));
  },
  setSettingsOpen: (open, tab) => {
    if (open) {
      set((state) => ({
        ...SHELL_ALL_RESET,
        settingsOpen: true,
        settingsTab: tab ?? state.settingsTab,
        settingsListFirst: tab === undefined,
      }));
      return;
    }
    set((state) => ({ settingsOpen: false, settingsTab: tab ?? state.settingsTab }));
  },
  openProjectSetup: (preview) => {
    set((state) => ({
      ...SHELL_MODAL_RESET,
      ...SHELL_DRAWER_RESET,
      projectSetupPreview: preview,
      projectFoundingDraftId: state.projectFoundingDraftId ?? `found-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`,
    }));
  },
  closeProjectSetup: () => set({ projectSetupPreview: null }),
  clearProjectFoundingDraft: () => set({ projectFoundingDraftId: null }),
  setProjectStorageOpen: (open) => {
    if (open) {
      set({ ...SHELL_MODAL_RESET, ...SHELL_DRAWER_RESET, projectStorageOpen: true });
      return;
    }
    set({ projectStorageOpen: false });
  },
  openProjectShowcase: (projectId = null) => {
    set({ ...SHELL_ALL_RESET, projectShowcaseOpen: true, projectShowcasePodId: projectId });
  },
  closeProjectShowcase: () => set({ projectShowcaseOpen: false, projectShowcasePodId: null }),
  requestSeatMove: (request) => set({ seatMoveRequest: request }),
  cancelSeatMove: () =>
    set((state) => ({
      seatMoveRequest: null,
      seatMoveCancelled: state.seatMoveRequest
        ? { seatId: state.seatMoveRequest.seatId, nonce: (state.seatMoveCancelled?.nonce ?? 0) + 1 }
        : state.seatMoveCancelled,
    })),
  setPaletteOpen: (open) => {
    if (open) {
      set((state) => ({
        ...SHELL_ALL_RESET,
        paletteOpen: true,
        zenBeforePalette: state.zenMode || state.zenBeforePalette,
      }));
      return;
    }
    set({ paletteOpen: false, zenBeforePalette: false });
  },
  setQuickPromptExpanded: (expanded) => set({ quickPromptExpanded: expanded }),
  setZenMode: (enabled) => {
    if (enabled) {
      set({ ...SHELL_ALL_RESET, zenMode: true });
      return;
    }
    set({ zenMode: false, zenBeforePalette: false });
  },
  toggleZenMode: () => {
    const next = !useUiStore.getState().zenMode;
    useUiStore.getState().setZenMode(next);
  },
  toggleMinimap: () => setPersisted({ minimapOpen: !get().minimapOpen }),
  setGuildTheme: (guildTheme) => setPersisted({ guildTheme }),
  setLightingMood: (lightingMood) => setPersisted({ lightingMood, lightingAuto: false }),
  setLightingAuto: (lightingAuto) => setPersisted(lightingAuto ? { lightingAuto, lightingMood: moodNow() } : { lightingAuto }),
  setReduceMotionOverride: (reduceMotionOverride) => setPersisted({ reduceMotionOverride }),
  setGraphicsQuality: (graphicsQuality) => setPersisted({ graphicsQuality }),
  setEnterToSend: (enterToSend) => setPersisted({ enterToSend }),
  setIdleWanderingEnabled: (idleWanderingEnabled) => setPersisted({ idleWanderingEnabled }),
  setShowSpeechBubbles: (showSpeechBubbles) => setPersisted({ showSpeechBubbles }),
  setShowNameplates: (showNameplates) => setPersisted({ showNameplates }),
  setHoverTipDelayMs: (ms) => setPersisted({ hoverTipDelayMs: clampHoverTipDelayMs(ms) }),
  setInterfaceScale: (percent) => setPersisted({ interfaceScale: clampInterfaceScale(percent) }),
  setDevWalkOnDrop: (enabled) => setPersisted({ devWalkOnDrop: DEV_TOGGLES_ENABLED && enabled }),
  setMobileTab: (tab) => set({ mobileTab: tab }),
  dismissShellOverlays: () => set({ ...SHELL_ALL_RESET }),
  setCompanionUnlocked: (unlocked) => set(unlocked ? { companionUnlocked: true, companionLockPreview: false } : { companionUnlocked: false }),
  setCompanionLockPreview: (locked) => set(locked ? { companionLockPreview: true, companionUnlocked: false } : { companionLockPreview: false }),
  openWorkbenchTab: (tab, options) => {
    if (get().pocketHosted) {
      openOnPhone(tab);
      return;
    }
    set((state) => {
      const next = openTab(state.workbench, tab, options);
      if (next === state.workbench) return {};
      return next.mode !== "closed" && state.zenMode
        ? { workbench: next, zenMode: false, zenBeforePalette: false }
        : { workbench: next };
    });
  },
  switchWorkbenchTabKind: (groupId, tabId, kind, options) =>
    set((state) => {
      const next = switchTabKind(state.workbench, groupId, tabId, kind, {
        ...(options?.clearChild !== undefined ? { clearChild: options.clearChild } : {}),
      });
      const turnSeatId = options?.seatId ?? state.selectedSeatId;
      const focusedTurn = options?.turnId && turnSeatId ? { seatId: turnSeatId, turnId: options.turnId } : null;
      if (next === state.workbench && focusedTurn === null) return {};
      return {
        workbench: next,
        focusedApprovalId: null,
        focusedTurn,
        ...(next.mode !== "closed" && state.zenMode ? { zenMode: false, zenBeforePalette: false } : {}),
      };
    }),
  pinWorkbenchTab: (groupId, tabId) =>
    set((state) => {
      const next = pinTab(state.workbench, groupId, tabId);
      return next === state.workbench ? {} : { workbench: next };
    }),
  focusWorkbenchTab: (groupId, tabId) =>
    set((state) => {
      const next = focusTab(state.workbench, groupId, tabId);
      if (next === state.workbench) return {};
      return next.mode !== "closed" && state.zenMode
        ? { workbench: next, zenMode: false, zenBeforePalette: false }
        : { workbench: next };
    }),
  splitWorkbenchTabRight: (groupId, tabId) =>
    set((state) => {
      const next = splitTabRight(state.workbench, groupId, tabId);
      return next === state.workbench ? {} : { workbench: next };
    }),
  duplicateWorkbenchTab: (groupId, tabId) =>
    set((state) => {
      const next = duplicateTab(state.workbench, groupId, tabId);
      return next === state.workbench ? {} : { workbench: next };
    }),
  moveWorkbenchTab: (fromGroupId, tabId, toGroupId, targetIndex) =>
    set((state) => {
      const next = moveTabToGroup(state.workbench, fromGroupId, tabId, toGroupId, targetIndex);
      return next === state.workbench ? {} : { workbench: next };
    }),
  closeWorkbenchTab: (groupId, tabId) => closeTabs((workbench) => closeTab(workbench, groupId, tabId)),
  closeOtherWorkbenchTabs: (groupId, tabId) => closeTabs((workbench) => closeOtherTabs(workbench, groupId, tabId)),
  closeWorkbenchTabsToRight: (groupId, tabId) => closeTabs((workbench) => closeTabsToRight(workbench, groupId, tabId)),
  closeAllWorkbenchTabs: (groupId) => closeTabs((workbench) => closeAllTabs(workbench, groupId)),
  setWorkbenchHosted: (hosted) => set((state) => (state.workbenchHosted === hosted ? {} : { workbenchHosted: hosted })),
  setPocketHosted: (hosted) => set({ pocketHosted: hosted, pocketViewers: NO_VIEWERS }),
  closePocketViewer: () => set((state) => ({ pocketViewers: state.pocketViewers.slice(0, -1) })),
  setWorkbenchMode: (mode) =>
    set((state) => {
      const next = setMode(state.workbench, mode);
      if (next === state.workbench) return {};
      return next.mode !== "closed" && state.zenMode
        ? { workbench: next, zenMode: false, zenBeforePalette: false }
        : { workbench: next };
    }),
  setWorkbenchDockedWidth: (widthPx, viewportWidthPx) => {
    const current = get().workbench;
    const next = setDockedWidth(current, widthPx, viewportWidthPx);
    if (next === current && get().workbenchDockedWidthPx === next.dockedWidthPx) return;
    set({ workbench: next, workbenchDockedWidthPx: next.dockedWidthPx });
    savePersistedUi(get());
  },
  resizeWorkbenchGroups: (leftIndex, deltaPx, availableWidthPx) =>
    set((state) => {
      const next = resizeGroups(state.workbench, leftIndex, deltaPx, availableWidthPx);
      return next === state.workbench ? {} : { workbench: next };
    }),
  toggleWorkbenchSoloGroup: (groupId) =>
    set((state) => {
      const next = toggleSoloGroup(state.workbench, groupId);
      return next === state.workbench ? {} : { workbench: next };
    }),
  setActiveWorkbenchGroup: (groupId) =>
    set((state) => {
      const next = setActiveGroup(state.workbench, groupId);
      return next === state.workbench ? {} : { workbench: next };
    }),
  pruneWorkbenchForSnapshot: (snapshot) => {
    const liveSeatIds = new Set(snapshot.seats.filter((seat) => seat.lifecycleState !== "retired").map((seat) => seat.seatId));
    const liveProjectIds = new Set(snapshot.projects.filter((pod) => pod.orphanedAt === null).map((pod) => pod.id));
    useChatUnreadStore.getState().pruneMissingTargets(liveSeatIds, liveProjectIds);
    set((state) => {
      const next = pruneWorkbenchBySnapshot(state.workbench, snapshot);
      return next === state.workbench ? {} : { workbench: next };
    });
  },
  getActiveConversationTarget: () => {
    if (!get().pocketHosted) return resolveActiveConversationTarget(get().workbench);
    const chat = usePocketStore.getState().chatTarget;
    if (chat === null) return null;
    if (chat.kind === "pod") return { kind: "project_talk", projectId: chat.projectId };
    return { kind: "seat", seatId: chat.seatId, ...(chat.kind === "child" ? { childId: chat.childId } : {}) };
  },
  };
});

// Auto lighting: check the clock each minute and ease into the next mood when the hour turns over.
if (typeof window !== "undefined") {
  const clock = window.setInterval(() => {
    const { lightingAuto, lightingMood } = useUiStore.getState();
    const next = moodNow();
    if (!lightingAuto || next === lightingMood) return;
    if (!prefersReducedMotion()) fadeIntoNextMood();
    useUiStore.setState({ lightingMood: next });
  }, 60_000);
  const stopMoodHours = onDevicePrefChange("appearance.moodHours", () => {
    const { lightingAuto, lightingMood } = useUiStore.getState();
    const next = moodNow();
    if (lightingAuto && next !== lightingMood) useUiStore.setState({ lightingMood: next });
  });
  import.meta.hot?.dispose(() => {
    window.clearInterval(clock);
    stopMoodHours();
  });
}

// Mirror ambient presentation onto <html> whenever theme, mood, or motion preference changes.
useUiStore.subscribe((state, previous) => {
  if (state.guildTheme !== previous.guildTheme) applyGuildTheme(state.guildTheme);
  if (state.lightingMood !== previous.lightingMood) applyLightingMood(state.lightingMood);
  if (state.reduceMotionOverride !== previous.reduceMotionOverride) {
    applyMotionPreference(motionPreferenceOf(state.reduceMotionOverride));
  }
  if (state.graphicsQuality !== previous.graphicsQuality) {
    applyGraphicsQuality(state.graphicsQuality);
  }
  if (
    state.workbench.mode !== previous.workbench.mode ||
    state.workbench.groups !== previous.workbench.groups ||
    state.workbench.activeGroupId !== previous.workbench.activeGroupId ||
    state.workbench.soloGroupId !== previous.workbench.soloGroupId
  ) {
    savePersistedWorkbench(state.workbench);
  }
});

// The seat (and subagent) shown in the focused workbench tab is the campus selection (pills, scene highlight, quick prompt).
useUiStore.subscribe((state, previous) => {
  if (!state.workbenchHosted || state.workbench === previous.workbench) return;
  const tab = activeWorkbenchTab(state.workbench);
  const seatId = tab?.seatId ?? null;
  const childId = tab?.childId ?? null;
  if (seatId === null) return;
  if (seatId === state.selectedSeatId && childId === state.selectedChildId) return;
  useUiStore.setState({ selectedSeatId: seatId, selectedChildId: childId, focusedApprovalId: null, focusedTurn: null });
});

function isActivityTabVisible(state: Pick<UiState, "workbench" | "zenMode" | "buildModeEnabled">): boolean {
  if (!isWorkbenchVisible(state)) return false;
  const { groups, soloGroupId } = state.workbench;
  const shown = soloGroupId !== null ? groups.filter((group) => group.id === soloGroupId) : groups;
  return shown.some((group) => {
    const active = group.tabs.find((tab) => tab.id === group.activeTabId) ?? group.tabs[0];
    return active?.kind === "activity";
  });
}

// Keep Activity store's unread suppression synced with whether an Activity workbench tab is visible.
useUiStore.subscribe((state, previous) => {
  if (
    state.workbench === previous.workbench &&
    state.zenMode === previous.zenMode &&
    state.buildModeEnabled === previous.buildModeEnabled
  ) {
    return;
  }
  useActivityStore.getState().setViewing(isActivityTabVisible(state));
});

// Keep agent chat unread counters synced with whichever chat threads are currently visible on screen.
function syncDesktopVisibleChatThreads(state: UiState): void {
  useChatUnreadStore.getState().setDesktopVisibleThreads(visibleDesktopChatThreadKeys(state));
}

syncDesktopVisibleChatThreads(useUiStore.getState());

useUiStore.subscribe((state, previous) => {
  if (
    state.workbenchHosted === previous.workbenchHosted &&
    state.workbench === previous.workbench &&
    state.zenMode === previous.zenMode &&
    state.buildModeEnabled === previous.buildModeEnabled &&
    state.inspectorOpen === previous.inspectorOpen &&
    state.inspectorTab === previous.inspectorTab &&
    state.selectedSeatId === previous.selectedSeatId &&
    state.selectedChildId === previous.selectedChildId &&
    state.projectTalkPodId === previous.projectTalkPodId
  ) {
    return;
  }
  syncDesktopVisibleChatThreads(state);
});

/** Re-read live `localStorage` for `acr.ui` without echoing a write back. */
export function syncUiStoreFromLiveStorage(): void {
  try {
    if (typeof window === "undefined") return;
    const parsed = parsePersistedUi(window.localStorage.getItem(UI_STORAGE_KEY));
    useUiStore.setState((state) => ({
      ...parsed,
      workbench:
        state.workbench.dockedWidthPx === parsed.workbenchDockedWidthPx
          ? state.workbench
          : { ...state.workbench, dockedWidthPx: parsed.workbenchDockedWidthPx },
    }));
  } catch {
    // Storage read unavailable: keep current in-memory preferences.
  }
}

/** Subscribe to cross-tab `storage` events so theme, mood, and UI preferences stay in sync live. */
export function attachUiStorageSync(): () => void {
  if (typeof window === "undefined" || typeof window.addEventListener !== "function") {
    return () => {};
  }
  const onStorage = (event: StorageEvent): void => {
    if (event.key !== null && event.key !== UI_STORAGE_KEY) return;
    try {
      if (event.storageArea && event.storageArea !== window.localStorage) return;
    } catch {
      return;
    }
    syncUiStoreFromLiveStorage();
  };
  window.addEventListener("storage", onStorage);
  return () => {
    window.removeEventListener("storage", onStorage);
  };
}

attachUiStorageSync();
