/**
 * UI shell store: which drawers / modals are open, the Inspector selection, Build Mode draft, and
 * ambient presentation (lighting mood + motion override, mirrored onto `<html>` via `ui/lib/theme`).
 */
import type { ApprovalId, ObjectId, ProjectId, SeatId } from "@acr/shared-types";
import { create } from "zustand";

import { DEFAULT_HOVER_TIP_DELAY_MS, clampHoverTipDelayMs } from "../campus/hoverTiming";
import type { BuildPlacementDraft, BuildPlacementPreview } from "../campus/types";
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

export type InspectorTab = "profile" | "chat" | "subagents" | "artifacts" | "reward";
export type MobileTab = "squad" | "approvals" | "chat" | "campus" | "stats";
export type StatsTab = "quotas" | "usage" | "turns" | "approvals" | "context" | "careers";
export type SettingsTab = "harnesses" | "swarm" | "appearance" | "shortcuts" | "companion" | "data" | "about";

/** Layer 2 of the drag guard: an active seat was dropped onto another pod's station. */
export interface SeatMoveRequest {
  seatId: SeatId;
  targetProjectId: ProjectId;
  targetObjectId: ObjectId;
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
  inspectorWidthPx: number;
  inspectorSplitWidthPx: number;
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
  rosterOpen: boolean;
  quickPromptExpanded: boolean;
  /** Session-only Zen / Cinema HUD mode (never persisted to localStorage). */
  zenMode: boolean;
  /** True when Command Palette opened directly from Zen Mode so the palette still offers "Exit Zen Mode". */
  zenBeforePalette: boolean;
  mobileTab: MobileTab;
  companionUnlocked: boolean;
  /** Manually locked Pocket Companion (tests the unlock flow on any transport). */
  companionLockPreview: boolean;
}

export interface UiActions {
  openInspector: (seatId: SeatId, options?: { childId?: string | null; tab?: InspectorTab; approvalId?: ApprovalId | null; turnId?: string | null }) => void;
  closeInspector: () => void;
  clearFocusedApproval: () => void;
  setInspectorTab: (tab: InspectorTab) => void;
  selectChild: (childId: string | null) => void;
  setInspectorWidth: (px: number) => void;
  setInspectorSplitWidth: (px: number) => void;
  openProjectTalk: (projectId: ProjectId) => void;
  closeProjectTalk: () => void;
  openWhiteboard: (projectId: ProjectId) => void;
  closeWhiteboard: () => void;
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
  setRosterOpen: (open: boolean) => void;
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
  setInterfaceScale: (percent: number) => void;
  setDevWalkOnDrop: (enabled: boolean) => void;
  setMobileTab: (tab: MobileTab) => void;
  setCompanionUnlocked: (unlocked: boolean) => void;
  setCompanionLockPreview: (locked: boolean) => void;
}

export type UiStore = UiState & UiActions;

function isLightingMood(value: unknown): value is LightingMood {
  return typeof value === "string" && (LIGHTING_MOODS as readonly string[]).includes(value);
}

function defaultPersistedUi(): PersistedUi {
  return {
    guildTheme: DEFAULT_GUILD_THEME,
    lightingMood: moodForTime(),
    lightingAuto: true,
    reduceMotionOverride: null,
    graphicsQuality: DEFAULT_GRAPHICS_QUALITY,
    enterToSend: true,
    idleWanderingEnabled: true,
    showSpeechBubbles: true,
    showNameplates: "always",
    inspectorWidthPx: INSPECTOR_DEFAULT_WIDTH_PX,
    inspectorSplitWidthPx: INSPECTOR_SPLIT_DEFAULT_WIDTH_PX,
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
    const rawWidth = own("inspectorWidthPx");
    const rawSplitWidth = own("inspectorSplitWidthPx");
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
      inspectorWidthPx: typeof rawWidth === "number" && Number.isFinite(rawWidth) ? rawWidth : fallback.inspectorWidthPx,
      inspectorSplitWidthPx:
        typeof rawSplitWidth === "number" && Number.isFinite(rawSplitWidth) && rawSplitWidth > 0
          ? rawSplitWidth
          : fallback.inspectorSplitWidthPx,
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
    const payload: PersistedUi = {
      guildTheme: state.guildTheme,
      lightingMood: state.lightingMood,
      lightingAuto: state.lightingAuto,
      reduceMotionOverride: state.reduceMotionOverride,
      graphicsQuality: state.graphicsQuality,
      enterToSend: state.enterToSend,
      idleWanderingEnabled: state.idleWanderingEnabled,
      showSpeechBubbles: state.showSpeechBubbles,
      showNameplates: state.showNameplates,
      inspectorWidthPx: state.inspectorWidthPx,
      inspectorSplitWidthPx: state.inspectorSplitWidthPx,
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
  rosterOpen: false,
  projectStorageOpen: false,
  projectSetupPreview: null,
} as const;

const SHELL_DRAWER_RESET = {
  inspectorOpen: false,
  focusedApprovalId: null,
  projectTalkPodId: null,
} as const;

const SHELL_ALL_RESET = {
  ...SHELL_MODAL_RESET,
  ...SHELL_DRAWER_RESET,
  buildModeEnabled: false,
  buildDraft: null,
} as const;

const persisted = loadPersistedUi();
applyGuildTheme(persisted.guildTheme);
applyLightingMood(persisted.lightingMood);
applyMotionPreference(motionPreferenceOf(persisted.reduceMotionOverride));
applyGraphicsQuality(persisted.graphicsQuality);

export const useUiStore = create<UiStore>()((set, get) => {
  const setPersisted = (patch: Partial<PersistedUi>): void => {
    set(patch);
    savePersistedUi(get());
  };
  return {
  ...persisted,
  inspectorOpen: false,
  selectedSeatId: null,
  selectedChildId: null,
  inspectorTab: "chat",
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
  settingsTab: "harnesses",
  projectSetupPreview: null,
  projectFoundingDraftId: null,
  projectStorageOpen: false,
  projectShowcaseOpen: false,
  projectShowcasePodId: null,
  seatMoveRequest: null,
  seatMoveCancelled: null,
  paletteOpen: false,
  rosterOpen: false,
  quickPromptExpanded: false,
  zenMode: false,
  zenBeforePalette: false,
  mobileTab: "squad",
  companionUnlocked: false,
  companionLockPreview: false,

  openInspector: (seatId, options = {}) => {
    useActivityStore.getState().closeDrawer();
    set((state) => ({
      ...SHELL_ALL_RESET,
      inspectorOpen: true,
      selectedSeatId: seatId,
      selectedChildId: options.childId === undefined ? (state.selectedSeatId === seatId ? state.selectedChildId : null) : options.childId,
      inspectorTab: options.tab ?? (state.inspectorOpen ? state.inspectorTab : "chat"),
      focusedApprovalId: options.approvalId ?? null,
      focusedApprovalNonce: options.approvalId ? state.focusedApprovalNonce + 1 : state.focusedApprovalNonce,
      focusedTurn: options.turnId ? { seatId, turnId: options.turnId } : null,
    }));
  },
  closeInspector: () => set({ inspectorOpen: false, focusedApprovalId: null }),
  clearFocusedApproval: () => set({ focusedApprovalId: null }),
  setInspectorTab: (tab) => set({ inspectorTab: tab, focusedApprovalId: null }),
  selectChild: (childId) => set({ selectedChildId: childId, inspectorTab: "chat", focusedApprovalId: null }),
  setInspectorWidth: (px) => setPersisted({ inspectorWidthPx: Math.round(px) }),
  setInspectorSplitWidth: (px) => setPersisted({ inspectorSplitWidthPx: Math.round(px) }),
  // One right-hand drawer at a time: Project Talk, Inspector, and Activity replace each other (and exit Build Mode).
  openProjectTalk: (projectId) => {
    useActivityStore.getState().closeDrawer();
    set({ ...SHELL_ALL_RESET, projectTalkPodId: projectId });
  },
  closeProjectTalk: () => set({ projectTalkPodId: null }),
  openWhiteboard: (projectId) => {
    useActivityStore.getState().closeDrawer();
    set({ ...SHELL_ALL_RESET, whiteboardPodId: projectId });
  },
  closeWhiteboard: () => set({ whiteboardPodId: null }),
  markWhiteboardSeen: (projectId, seq) =>
    set((state) =>
      (state.whiteboardSeenSeq[projectId] ?? 0) >= seq ? {} : { whiteboardSeenSeq: { ...state.whiteboardSeenSeq, [projectId]: seq } },
    ),
  setBuildMode: (enabled) => {
    if (enabled) {
      useActivityStore.getState().closeDrawer();
      set({ ...SHELL_ALL_RESET, buildModeEnabled: true });
      return;
    }
    set({ buildModeEnabled: false, buildDraft: null });
  },
  setBuildDraft: (draft) => set({ buildDraft: draft }),
  setCreativeModeUnlocked: (unlocked) => set({ creativeModeUnlocked: unlocked }),
  setSearchOpen: (open) => {
    if (open) {
      useActivityStore.getState().closeDrawer();
      set({ ...SHELL_ALL_RESET, searchOpen: true });
      return;
    }
    set({ searchOpen: false });
  },
  openProjectActions: (projectId) => {
    useActivityStore.getState().closeDrawer();
    set({ ...SHELL_ALL_RESET, actionsPodId: projectId });
  },
  closeProjectActions: () => set({ actionsPodId: null }),
  setStatsOpen: (open, tab) => {
    if (open) {
      useActivityStore.getState().closeDrawer();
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
      useActivityStore.getState().closeDrawer();
      set((state) => ({
        ...SHELL_ALL_RESET,
        settingsOpen: true,
        settingsTab: tab ?? state.settingsTab,
      }));
      return;
    }
    set((state) => ({ settingsOpen: false, settingsTab: tab ?? state.settingsTab }));
  },
  openProjectSetup: (preview) => {
    useActivityStore.getState().closeDrawer();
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
      useActivityStore.getState().closeDrawer();
      set({ ...SHELL_MODAL_RESET, ...SHELL_DRAWER_RESET, projectStorageOpen: true });
      return;
    }
    set({ projectStorageOpen: false });
  },
  openProjectShowcase: (projectId = null) => {
    useActivityStore.getState().closeDrawer();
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
      useActivityStore.getState().closeDrawer();
      set((state) => ({
        ...SHELL_ALL_RESET,
        paletteOpen: true,
        zenBeforePalette: state.zenMode || state.zenBeforePalette,
      }));
      return;
    }
    set({ paletteOpen: false, zenBeforePalette: false });
  },
  setRosterOpen: (open) => {
    if (open) {
      useActivityStore.getState().closeDrawer();
      set({ ...SHELL_ALL_RESET, rosterOpen: true });
      return;
    }
    set({ rosterOpen: false });
  },
  setQuickPromptExpanded: (expanded) => set({ quickPromptExpanded: expanded }),
  setZenMode: (enabled) => {
    if (enabled) {
      useActivityStore.getState().closeDrawer();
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
  setLightingAuto: (lightingAuto) => setPersisted(lightingAuto ? { lightingAuto, lightingMood: moodForTime() } : { lightingAuto }),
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
  setCompanionUnlocked: (unlocked) => set(unlocked ? { companionUnlocked: true, companionLockPreview: false } : { companionUnlocked: false }),
  setCompanionLockPreview: (locked) => set(locked ? { companionLockPreview: true, companionUnlocked: false } : { companionLockPreview: false }),
  };
});

// Auto lighting: check the clock each minute and ease into the next mood when the hour turns over.
if (typeof window !== "undefined") {
  const clock = window.setInterval(() => {
    const { lightingAuto, lightingMood } = useUiStore.getState();
    const next = moodForTime();
    if (!lightingAuto || next === lightingMood) return;
    if (!prefersReducedMotion()) fadeIntoNextMood();
    useUiStore.setState({ lightingMood: next });
  }, 60_000);
  import.meta.hot?.dispose(() => window.clearInterval(clock));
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
});

// Mutual exclusion: opening the Activity Drawer exits Zen Mode, Build Mode, Palette, modals, setup previews, and competing drawers.
useActivityStore.subscribe((state, previous) => {
  if (!state.open || previous.open) return;
  const ui = useUiStore.getState();
  if (
    ui.zenMode ||
    ui.buildModeEnabled ||
    ui.paletteOpen ||
    ui.inspectorOpen ||
    ui.projectTalkPodId !== null ||
    ui.searchOpen ||
    ui.actionsPodId !== null ||
    ui.statsOpen ||
    ui.settingsOpen ||
    ui.whiteboardPodId !== null ||
    ui.projectShowcaseOpen ||
    ui.rosterOpen ||
    ui.projectStorageOpen ||
    ui.projectSetupPreview !== null
  ) {
    useUiStore.setState({ ...SHELL_ALL_RESET });
  }
});

/** Re-read live `localStorage` for `acr.ui` without echoing a write back. */
export function syncUiStoreFromLiveStorage(): void {
  try {
    if (typeof window === "undefined") return;
    useUiStore.setState(parsePersistedUi(window.localStorage.getItem(UI_STORAGE_KEY)));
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
