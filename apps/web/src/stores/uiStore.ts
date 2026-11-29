/**
 * UI shell store: which drawers / modals are open, the Inspector selection, Build Mode draft, and
 * ambient presentation (lighting mood + motion override, mirrored onto `<html>` via `ui/lib/theme`).
 */
import type { ApprovalId, ObjectId, ProjectId, SeatId } from "@acr/shared-types";
import { create } from "zustand";

import { DEFAULT_HOVER_TIP_DELAY_MS, clampHoverTipDelayMs } from "../campus/hoverTiming";
import type { BuildPlacementDraft, BuildPlacementPreview } from "../campus/types";
import type { LightingMood, MotionPreference } from "../ui";
import { LIGHTING_MOODS, applyLightingMood, applyMotionPreference } from "../ui";

export type InspectorTab = "profile" | "chat" | "subagents" | "artifacts" | "terminal" | "reward";
export type MobileTab = "squad" | "approvals" | "chat" | "campus" | "stats";
export type StatsTab = "quotas" | "usage" | "context" | "careers";
export type SettingsTab = "harnesses" | "swarm" | "appearance" | "companion";

/** Layer 2 of the drag guard: an active seat was dropped onto another pod's station. */
export interface SeatMoveRequest {
  seatId: SeatId;
  targetProjectId: ProjectId;
  targetObjectId: ObjectId;
}

export { DEFAULT_HOVER_TIP_DELAY_MS };
export const INSPECTOR_DEFAULT_WIDTH_PX = 460;
export const PROJECT_TALK_DRAWER_WIDTH_PX = 480;
const STORAGE_KEY = "acr.ui";

interface PersistedUi {
  lightingMood: LightingMood;
  reduceMotionOverride: boolean | null;
  inspectorWidthPx: number;
  minimapOpen: boolean;
  hoverTipDelayMs: number;
}

export interface UiState extends PersistedUi {
  inspectorOpen: boolean;
  selectedSeatId: SeatId | null;
  selectedChildId: string | null;
  inspectorTab: InspectorTab;
  /** Pending approval the Inspector chat should scroll to / highlight inline (HUD seal, roster, campus). */
  focusedApprovalId: ApprovalId | null;
  /** Monotonic counter bumped on each explicit approval-focus request so repeated clicks re-scroll (P2 #4). */
  focusedApprovalNonce: number;
  projectTalkPodId: ProjectId | null;
  whiteboardPodId: ProjectId | null;
  /** Highest whiteboard post `seq` the user has seen, per pod (unread badges). */
  whiteboardSeenSeq: Record<ProjectId, number>;
  buildModeEnabled: boolean;
  buildDraft: BuildPlacementDraft | null;
  creativeModeUnlocked: boolean;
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
  paletteOpen: boolean;
  rosterOpen: boolean;
  quickPromptExpanded: boolean;
  mobileTab: MobileTab;
  companionUnlocked: boolean;
  /** Manually locked Pocket Companion (tests the unlock flow on any transport). */
  companionLockPreview: boolean;
}

export interface UiActions {
  openInspector: (seatId: SeatId, options?: { childId?: string | null; tab?: InspectorTab; approvalId?: ApprovalId | null }) => void;
  closeInspector: () => void;
  clearFocusedApproval: () => void;
  setInspectorTab: (tab: InspectorTab) => void;
  selectChild: (childId: string | null) => void;
  setInspectorWidth: (px: number) => void;
  openProjectTalk: (projectId: ProjectId) => void;
  closeProjectTalk: () => void;
  openWhiteboard: (projectId: ProjectId) => void;
  closeWhiteboard: () => void;
  markWhiteboardSeen: (projectId: ProjectId, seq: number) => void;
  setBuildMode: (enabled: boolean) => void;
  setBuildDraft: (draft: BuildPlacementDraft | null) => void;
  setCreativeModeUnlocked: (unlocked: boolean) => void;
  setStatsOpen: (open: boolean, tab?: StatsTab) => void;
  setSettingsOpen: (open: boolean, tab?: SettingsTab) => void;
  openProjectSetup: (preview: BuildPlacementPreview) => void;
  closeProjectSetup: () => void;
  clearProjectFoundingDraft: () => void;
  setProjectStorageOpen: (open: boolean) => void;
  openProjectShowcase: (projectId?: ProjectId | null) => void;
  closeProjectShowcase: () => void;
  requestSeatMove: (request: SeatMoveRequest | null) => void;
  setPaletteOpen: (open: boolean) => void;
  setRosterOpen: (open: boolean) => void;
  setQuickPromptExpanded: (expanded: boolean) => void;
  toggleMinimap: () => void;
  setLightingMood: (mood: LightingMood) => void;
  setReduceMotionOverride: (override: boolean | null) => void;
  setHoverTipDelayMs: (ms: number) => void;
  setMobileTab: (tab: MobileTab) => void;
  setCompanionUnlocked: (unlocked: boolean) => void;
  setCompanionLockPreview: (locked: boolean) => void;
}

export type UiStore = UiState & UiActions;

function isLightingMood(value: unknown): value is LightingMood {
  return typeof value === "string" && (LIGHTING_MOODS as readonly string[]).includes(value);
}

function loadPersisted(): PersistedUi {
  const fallback: PersistedUi = {
    lightingMood: "morning",
    reduceMotionOverride: null,
    inspectorWidthPx: INSPECTOR_DEFAULT_WIDTH_PX,
    minimapOpen: false,
    hoverTipDelayMs: DEFAULT_HOVER_TIP_DELAY_MS,
  };
  try {
    const raw = window.localStorage.getItem(STORAGE_KEY);
    if (!raw) return fallback;
    const parsed = JSON.parse(raw) as Partial<Record<keyof PersistedUi, unknown>>;
    return {
      lightingMood: isLightingMood(parsed.lightingMood) ? parsed.lightingMood : fallback.lightingMood,
      reduceMotionOverride: typeof parsed.reduceMotionOverride === "boolean" ? parsed.reduceMotionOverride : null,
      inspectorWidthPx: typeof parsed.inspectorWidthPx === "number" ? parsed.inspectorWidthPx : fallback.inspectorWidthPx,
      minimapOpen: parsed.minimapOpen === true,
      hoverTipDelayMs: typeof parsed.hoverTipDelayMs === "number" ? clampHoverTipDelayMs(parsed.hoverTipDelayMs) : fallback.hoverTipDelayMs,
    };
  } catch {
    return fallback;
  }
}

export function motionPreferenceOf(override: boolean | null): MotionPreference {
  if (override === null) return "system";
  return override ? "reduce" : "full";
}

const persisted = loadPersisted();
applyLightingMood(persisted.lightingMood);
applyMotionPreference(motionPreferenceOf(persisted.reduceMotionOverride));

export const useUiStore = create<UiStore>()((set) => ({
  ...persisted,
  inspectorOpen: false,
  selectedSeatId: null,
  selectedChildId: null,
  inspectorTab: "chat",
  focusedApprovalId: null,
  focusedApprovalNonce: 0,
  projectTalkPodId: null,
  whiteboardPodId: null,
  whiteboardSeenSeq: {},
  buildModeEnabled: false,
  buildDraft: null,
  creativeModeUnlocked: false,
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
  paletteOpen: false,
  rosterOpen: false,
  quickPromptExpanded: false,
  mobileTab: "squad",
  companionUnlocked: false,
  companionLockPreview: false,

  openInspector: (seatId, options = {}) =>
    set((state) => ({
      inspectorOpen: true,
      projectTalkPodId: null,
      selectedSeatId: seatId,
      selectedChildId: options.childId === undefined ? (state.selectedSeatId === seatId ? state.selectedChildId : null) : options.childId,
      inspectorTab: options.tab ?? (state.inspectorOpen ? state.inspectorTab : "chat"),
      focusedApprovalId: options.approvalId ?? null,
      focusedApprovalNonce: options.approvalId ? state.focusedApprovalNonce + 1 : state.focusedApprovalNonce,
    })),
  closeInspector: () => set({ inspectorOpen: false, focusedApprovalId: null }),
  clearFocusedApproval: () => set({ focusedApprovalId: null }),
  setInspectorTab: (tab) => set({ inspectorTab: tab, focusedApprovalId: null }),
  selectChild: (childId) => set({ selectedChildId: childId, inspectorTab: "chat", focusedApprovalId: null }),
  setInspectorWidth: (px) => set({ inspectorWidthPx: Math.round(px) }),
  // One right-hand drawer at a time: Project Talk and the Inspector replace each other.
  openProjectTalk: (projectId) => set({ projectTalkPodId: projectId, inspectorOpen: false, focusedApprovalId: null }),
  closeProjectTalk: () => set({ projectTalkPodId: null }),
  openWhiteboard: (projectId) => set({ whiteboardPodId: projectId }),
  closeWhiteboard: () => set({ whiteboardPodId: null }),
  markWhiteboardSeen: (projectId, seq) =>
    set((state) =>
      (state.whiteboardSeenSeq[projectId] ?? 0) >= seq ? {} : { whiteboardSeenSeq: { ...state.whiteboardSeenSeq, [projectId]: seq } },
    ),
  setBuildMode: (enabled) => set({ buildModeEnabled: enabled, buildDraft: null }),
  setBuildDraft: (draft) => set({ buildDraft: draft }),
  setCreativeModeUnlocked: (unlocked) => set({ creativeModeUnlocked: unlocked }),
  setStatsOpen: (open, tab) => set((state) => ({ statsOpen: open, statsTab: tab ?? state.statsTab })),
  setSettingsOpen: (open, tab) => set((state) => ({ settingsOpen: open, settingsTab: tab ?? state.settingsTab })),
  openProjectSetup: (preview) =>
    set((state) => ({
      projectSetupPreview: preview,
      projectFoundingDraftId: state.projectFoundingDraftId ?? `found-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`,
    })),
  closeProjectSetup: () => set({ projectSetupPreview: null }),
  clearProjectFoundingDraft: () => set({ projectFoundingDraftId: null }),
  setProjectStorageOpen: (open) => set({ projectStorageOpen: open }),
  openProjectShowcase: (projectId = null) => set({ projectShowcaseOpen: true, projectShowcasePodId: projectId }),
  closeProjectShowcase: () => set({ projectShowcaseOpen: false, projectShowcasePodId: null }),
  requestSeatMove: (request) => set({ seatMoveRequest: request }),
  setPaletteOpen: (open) => set({ paletteOpen: open }),
  setRosterOpen: (open) => set({ rosterOpen: open }),
  setQuickPromptExpanded: (expanded) => set({ quickPromptExpanded: expanded }),
  toggleMinimap: () => set((state) => ({ minimapOpen: !state.minimapOpen })),
  setLightingMood: (mood) => set({ lightingMood: mood }),
  setReduceMotionOverride: (override) => set({ reduceMotionOverride: override }),
  setHoverTipDelayMs: (ms) => set({ hoverTipDelayMs: clampHoverTipDelayMs(ms) }),
  setMobileTab: (tab) => set({ mobileTab: tab }),
  setCompanionUnlocked: (unlocked) => set(unlocked ? { companionUnlocked: true, companionLockPreview: false } : { companionUnlocked: false }),
  setCompanionLockPreview: (locked) => set(locked ? { companionLockPreview: true, companionUnlocked: false } : { companionLockPreview: false }),
}));

// Mirror ambient presentation onto <html> and persist the few durable preferences.
useUiStore.subscribe((state, previous) => {
  if (state.lightingMood !== previous.lightingMood) applyLightingMood(state.lightingMood);
  if (state.reduceMotionOverride !== previous.reduceMotionOverride) {
    applyMotionPreference(motionPreferenceOf(state.reduceMotionOverride));
  }
  const changed =
    state.lightingMood !== previous.lightingMood ||
    state.reduceMotionOverride !== previous.reduceMotionOverride ||
    state.inspectorWidthPx !== previous.inspectorWidthPx ||
    state.minimapOpen !== previous.minimapOpen ||
    state.hoverTipDelayMs !== previous.hoverTipDelayMs;
  if (!changed) return;
  try {
    const snapshot: PersistedUi = {
      lightingMood: state.lightingMood,
      reduceMotionOverride: state.reduceMotionOverride,
      inspectorWidthPx: state.inspectorWidthPx,
      minimapOpen: state.minimapOpen,
      hoverTipDelayMs: state.hoverTipDelayMs,
    };
    window.localStorage.setItem(STORAGE_KEY, JSON.stringify(snapshot));
  } catch {
    // Storage unavailable: preferences last for this session only.
  }
});
