/**
 * UI shell store: which drawers / modals are open, the Inspector selection, Build Mode draft, and
 * ambient presentation (lighting mood + motion override, mirrored onto `<html>` via `ui/lib/theme`).
 */
import type { ApprovalId, ObjectId, ProjectId, SeatId } from "@agc/shared-types";
import { create } from "zustand";

import type { BuildPlacementDraft, BuildPlacementPreview } from "../campus/types";
import type { LightingMood, MotionPreference } from "../ui";
import { LIGHTING_MOODS, applyLightingMood, applyMotionPreference } from "../ui";

export type InspectorTab = "chat" | "approvals" | "subagents" | "artifacts" | "terminal" | "reward";
export type MobileTab = "squad" | "approvals" | "chat" | "campus" | "stats";
export type StatsTab = "quotas" | "usage" | "context" | "careers";
export type SettingsTab = "harnesses" | "swarm" | "appearance" | "companion";

/** Layer 2 of the drag guard: an active seat was dropped onto another pod's station. */
export interface SeatMoveRequest {
  seatId: SeatId;
  targetProjectId: ProjectId;
  targetObjectId: ObjectId;
}

export const INSPECTOR_DEFAULT_WIDTH_PX = 460;
const STORAGE_KEY = "agc.ui";

interface PersistedUi {
  lightingMood: LightingMood;
  reduceMotionOverride: boolean | null;
  inspectorWidthPx: number;
  minimapOpen: boolean;
}

export interface UiState extends PersistedUi {
  inspectorOpen: boolean;
  selectedSeatId: SeatId | null;
  selectedChildId: string | null;
  inspectorTab: InspectorTab;
  /** Approval the Inspector should scroll to / highlight (from the HUD seal). */
  focusedApprovalId: ApprovalId | null;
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
  /** Pending new coding desk awaiting the Project Setup form (null = closed). */
  projectSetupPreview: BuildPlacementPreview | null;
  projectStorageOpen: boolean;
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
  setProjectStorageOpen: (open: boolean) => void;
  requestSeatMove: (request: SeatMoveRequest | null) => void;
  setPaletteOpen: (open: boolean) => void;
  setRosterOpen: (open: boolean) => void;
  setQuickPromptExpanded: (expanded: boolean) => void;
  toggleMinimap: () => void;
  setLightingMood: (mood: LightingMood) => void;
  setReduceMotionOverride: (override: boolean | null) => void;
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
  projectStorageOpen: false,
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
      inspectorTab: options.tab ?? state.inspectorTab,
      focusedApprovalId: options.approvalId ?? null,
    })),
  closeInspector: () => set({ inspectorOpen: false, focusedApprovalId: null }),
  setInspectorTab: (tab) => set({ inspectorTab: tab }),
  selectChild: (childId) => set({ selectedChildId: childId, inspectorTab: "chat" }),
  setInspectorWidth: (px) => set({ inspectorWidthPx: Math.round(px) }),
  // One right-hand drawer at a time: Project Talk and the Inspector replace each other.
  openProjectTalk: (projectId) => set({ projectTalkPodId: projectId, inspectorOpen: false }),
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
  openProjectSetup: (preview) => set({ projectSetupPreview: preview }),
  closeProjectSetup: () => set({ projectSetupPreview: null }),
  setProjectStorageOpen: (open) => set({ projectStorageOpen: open }),
  requestSeatMove: (request) => set({ seatMoveRequest: request }),
  setPaletteOpen: (open) => set({ paletteOpen: open }),
  setRosterOpen: (open) => set({ rosterOpen: open }),
  setQuickPromptExpanded: (expanded) => set({ quickPromptExpanded: expanded }),
  toggleMinimap: () => set((state) => ({ minimapOpen: !state.minimapOpen })),
  setLightingMood: (mood) => set({ lightingMood: mood }),
  setReduceMotionOverride: (override) => set({ reduceMotionOverride: override }),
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
    state.minimapOpen !== previous.minimapOpen;
  if (!changed) return;
  try {
    const snapshot: PersistedUi = {
      lightingMood: state.lightingMood,
      reduceMotionOverride: state.reduceMotionOverride,
      inspectorWidthPx: state.inspectorWidthPx,
      minimapOpen: state.minimapOpen,
    };
    window.localStorage.setItem(STORAGE_KEY, JSON.stringify(snapshot));
  } catch {
    // Storage unavailable — preferences last for this session only.
  }
});
