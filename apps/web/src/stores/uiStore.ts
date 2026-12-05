/**
 * UI shell store: which drawers / modals are open, the Inspector selection, Build Mode draft, and
 * ambient presentation (lighting mood + motion override, mirrored onto `<html>` via `ui/lib/theme`).
 */
import type { ApprovalId, ObjectId, ProjectId, SeatId } from "@acr/shared-types";
import { create } from "zustand";

import { DEFAULT_HOVER_TIP_DELAY_MS, clampHoverTipDelayMs } from "../campus/hoverTiming";
import type { BuildPlacementDraft, BuildPlacementPreview } from "../campus/types";
import type { GraphicsQuality, GuildTheme, LightingMood, MotionPreference } from "../ui/lib/theme";
import {
  DEFAULT_GRAPHICS_QUALITY,
  DEFAULT_GUILD_THEME,
  LIGHTING_MOODS,
  applyGraphicsQuality,
  applyGuildTheme,
  applyLightingMood,
  applyMotionPreference,
  isGraphicsQuality,
  isGuildTheme,
} from "../ui/lib/theme";
import { useActivityStore } from "./activityStore";

export type InspectorTab = "profile" | "chat" | "subagents" | "artifacts" | "reward";
export type MobileTab = "squad" | "approvals" | "chat" | "campus" | "stats";
export type StatsTab = "quotas" | "usage" | "turns" | "approvals" | "context" | "careers";
export type SettingsTab = "harnesses" | "swarm" | "appearance" | "shortcuts" | "companion" | "data";

/** Layer 2 of the drag guard: an active seat was dropped onto another pod's station. */
export interface SeatMoveRequest {
  seatId: SeatId;
  targetProjectId: ProjectId;
  targetObjectId: ObjectId;
}

export { DEFAULT_HOVER_TIP_DELAY_MS };
export const INSPECTOR_DEFAULT_WIDTH_PX = 460;
export const DEFAULT_INTERFACE_SCALE = 100;
export const INTERFACE_SCALES = [80, 90, 100, 110, 120, 130, 140, 150] as const;
const clampInterfaceScale = (percent: number): number => Math.round(Math.min(Math.max(percent, Math.min(...INTERFACE_SCALES)), Math.max(...INTERFACE_SCALES)));
export const PROJECT_TALK_DRAWER_WIDTH_PX = 480;
/** Legacy single-JSON storage key retained as a read-only migration fallback. */
export const UI_STORAGE_KEY = "acr.ui";

/** Independent per-preference localStorage keys so concurrent cross-tab writes never clobber unrelated settings. */
export const UI_PREF_KEYS = {
  guildTheme: "acr.ui.guildTheme",
  lightingMood: "acr.ui.lightingMood",
  reduceMotionOverride: "acr.ui.motion",
  graphicsQuality: "acr.ui.graphicsQuality",
  enterToSend: "acr.ui.enterToSend",
  idleWanderingEnabled: "acr.ui.idleWanderingEnabled",
  showSpeechBubbles: "acr.ui.showSpeechBubbles",
  showNameplates: "acr.ui.showNameplates",
  showMinimap: "acr.ui.showMinimap",
  inspectorWidthPx: "acr.ui.inspectorWidthPx",
  minimapOpen: "acr.ui.minimapOpen",
  hoverTipDelayMs: "acr.ui.hoverTipDelayMs",
  interfaceScale: "acr.ui.interfaceScale",
  devWalkOnDrop: "acr.ui.devWalkOnDrop",
} as const;

export type UiPrefField = keyof typeof UI_PREF_KEYS;
export type UiPrefStorageKey = (typeof UI_PREF_KEYS)[UiPrefField];

const PREF_KEY_TO_FIELD: Readonly<Record<UiPrefStorageKey, UiPrefField>> = {
  [UI_PREF_KEYS.guildTheme]: "guildTheme",
  [UI_PREF_KEYS.lightingMood]: "lightingMood",
  [UI_PREF_KEYS.reduceMotionOverride]: "reduceMotionOverride",
  [UI_PREF_KEYS.graphicsQuality]: "graphicsQuality",
  [UI_PREF_KEYS.enterToSend]: "enterToSend",
  [UI_PREF_KEYS.idleWanderingEnabled]: "idleWanderingEnabled",
  [UI_PREF_KEYS.showSpeechBubbles]: "showSpeechBubbles",
  [UI_PREF_KEYS.showNameplates]: "showNameplates",
  [UI_PREF_KEYS.showMinimap]: "showMinimap",
  [UI_PREF_KEYS.inspectorWidthPx]: "inspectorWidthPx",
  [UI_PREF_KEYS.minimapOpen]: "minimapOpen",
  [UI_PREF_KEYS.hoverTipDelayMs]: "hoverTipDelayMs",
  [UI_PREF_KEYS.interfaceScale]: "interfaceScale",
  [UI_PREF_KEYS.devWalkOnDrop]: "devWalkOnDrop",
};

function fieldForPrefKey(key: string): UiPrefField | null {
  return Object.prototype.hasOwnProperty.call(PREF_KEY_TO_FIELD, key)
    ? PREF_KEY_TO_FIELD[key as UiPrefStorageKey]
    : null;
}

export interface PersistedUi {
  guildTheme: GuildTheme;
  lightingMood: LightingMood;
  reduceMotionOverride: boolean | null;
  graphicsQuality: GraphicsQuality;
  /** When true, plain Enter sends messages; when false, Enter inserts a newline and Ctrl/Cmd+Enter sends. */
  enterToSend: boolean;
  idleWanderingEnabled: boolean;
  showSpeechBubbles: boolean;
  showNameplates: "always" | "hover";
  showMinimap: boolean;
  inspectorWidthPx: number;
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
  setReduceMotionOverride: (override: boolean | null) => void;
  setGraphicsQuality: (quality: GraphicsQuality) => void;
  setEnterToSend: (enabled: boolean) => void;
  setIdleWanderingEnabled: (value: PersistedUi["idleWanderingEnabled"]) => void;
  setShowSpeechBubbles: (value: PersistedUi["showSpeechBubbles"]) => void;
  setShowNameplates: (value: PersistedUi["showNameplates"]) => void;
  setShowMinimap: (value: PersistedUi["showMinimap"]) => void;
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
    lightingMood: "morning",
    reduceMotionOverride: null,
    graphicsQuality: DEFAULT_GRAPHICS_QUALITY,
    enterToSend: true,
    idleWanderingEnabled: true,
    showSpeechBubbles: true,
    showNameplates: "always",
    showMinimap: true,
    inspectorWidthPx: INSPECTOR_DEFAULT_WIDTH_PX,
    minimapOpen: false,
    hoverTipDelayMs: DEFAULT_HOVER_TIP_DELAY_MS,
    interfaceScale: DEFAULT_INTERFACE_SCALE,
    devWalkOnDrop: false,
  };
}

const hasOwn = Object.prototype.hasOwnProperty;

export function parsePersistedUi(raw: string | null): PersistedUi {
  const fallback = defaultPersistedUi();
  if (!raw) return fallback;
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return fallback;
    const record = parsed as Partial<Record<keyof PersistedUi, unknown>>;
    const rawTheme = hasOwn.call(record, "guildTheme") ? record.guildTheme : undefined;
    const rawMood = hasOwn.call(record, "lightingMood") ? record.lightingMood : undefined;
    const rawMotion = hasOwn.call(record, "reduceMotionOverride") ? record.reduceMotionOverride : undefined;
    const rawGraphics = hasOwn.call(record, "graphicsQuality") ? record.graphicsQuality : undefined;
    const rawEnterToSend = hasOwn.call(record, "enterToSend") ? record.enterToSend : undefined;
    const idleWanderingEnabled = hasOwn.call(record, "idleWanderingEnabled") ? record.idleWanderingEnabled : undefined;
    const showSpeechBubbles = hasOwn.call(record, "showSpeechBubbles") ? record.showSpeechBubbles : undefined;
    const showNameplates = hasOwn.call(record, "showNameplates") ? record.showNameplates : undefined;
    const showMinimap = hasOwn.call(record, "showMinimap") ? record.showMinimap : undefined;
    const rawWidth = hasOwn.call(record, "inspectorWidthPx") ? record.inspectorWidthPx : undefined;
    const rawMinimap = hasOwn.call(record, "minimapOpen") ? record.minimapOpen : undefined;
    const rawHover = hasOwn.call(record, "hoverTipDelayMs") ? record.hoverTipDelayMs : undefined;
    const rawScale = hasOwn.call(record, "interfaceScale") ? record.interfaceScale : undefined;
    const rawDevWalk = hasOwn.call(record, "devWalkOnDrop") ? record.devWalkOnDrop : undefined;
    return {
      guildTheme: isGuildTheme(rawTheme) ? rawTheme : fallback.guildTheme,
      lightingMood: isLightingMood(rawMood) ? rawMood : fallback.lightingMood,
      reduceMotionOverride: typeof rawMotion === "boolean" ? rawMotion : null,
      graphicsQuality: isGraphicsQuality(rawGraphics) ? rawGraphics : fallback.graphicsQuality,
      enterToSend: typeof rawEnterToSend === "boolean" ? rawEnterToSend : fallback.enterToSend,
      idleWanderingEnabled: typeof idleWanderingEnabled === "boolean" ? idleWanderingEnabled : fallback.idleWanderingEnabled,
      showSpeechBubbles: typeof showSpeechBubbles === "boolean" ? showSpeechBubbles : fallback.showSpeechBubbles,
      showNameplates: showNameplates === "hover" ? "hover" : fallback.showNameplates,
      showMinimap: typeof showMinimap === "boolean" ? showMinimap : fallback.showMinimap,
      inspectorWidthPx: typeof rawWidth === "number" && Number.isFinite(rawWidth) ? rawWidth : fallback.inspectorWidthPx,
      minimapOpen: rawMinimap === true,
      hoverTipDelayMs: typeof rawHover === "number" && Number.isFinite(rawHover) ? clampHoverTipDelayMs(rawHover) : fallback.hoverTipDelayMs,
      interfaceScale: typeof rawScale === "number" && Number.isFinite(rawScale) ? clampInterfaceScale(rawScale) : fallback.interfaceScale,
      devWalkOnDrop: DEV_TOGGLES_ENABLED && rawDevWalk === true,
    };
  } catch {
    return fallback;
  }
}

type StorageReadResult = { ok: true; value: string | null } | { ok: false };

function readStorageItemResult(key: string): StorageReadResult {
  try {
    if (typeof window === "undefined") return { ok: false };
    return { ok: true, value: window.localStorage.getItem(key) };
  } catch {
    return { ok: false };
  }
}

function parseFiniteNumber(raw: string, fallback: number): number {
  if (raw.trim() === "") return fallback;
  const parsed = Number(raw);
  return Number.isFinite(parsed) ? parsed : fallback;
}

function parseMotionOverrideKey(raw: string): boolean | null {
  if (raw === "reduce") return true;
  if (raw === "full") return false;
  return null;
}

function parsePrefKeyValue<F extends UiPrefField>(field: F, raw: string): PersistedUi[F] {
  const defaults = defaultPersistedUi();
  switch (field) {
    case "guildTheme":
      return (isGuildTheme(raw) ? raw : defaults.guildTheme) as PersistedUi[F];
    case "lightingMood":
      return (isLightingMood(raw) ? raw : defaults.lightingMood) as PersistedUi[F];
    case "reduceMotionOverride":
      return parseMotionOverrideKey(raw) as PersistedUi[F];
    case "graphicsQuality":
      return (isGraphicsQuality(raw) ? raw : defaults.graphicsQuality) as PersistedUi[F];
    case "enterToSend":
      return (raw !== "false") as PersistedUi[F];
    case "idleWanderingEnabled":
    case "showSpeechBubbles":
    case "showMinimap":
      return (raw !== "false") as PersistedUi[F];
    case "showNameplates":
      return (raw === "hover" ? "hover" : defaults.showNameplates) as PersistedUi[F];
    case "inspectorWidthPx":
      return parseFiniteNumber(raw, defaults.inspectorWidthPx) as PersistedUi[F];
    case "minimapOpen":
      return (raw === "true") as PersistedUi[F];
    case "hoverTipDelayMs":
      return clampHoverTipDelayMs(parseFiniteNumber(raw, defaults.hoverTipDelayMs)) as PersistedUi[F];
    case "interfaceScale":
      return clampInterfaceScale(parseFiniteNumber(raw, defaults.interfaceScale)) as PersistedUi[F];
    case "devWalkOnDrop":
      return (DEV_TOGGLES_ENABLED && raw === "true") as PersistedUi[F];
  }
}

type PrefReadSnapshot<F extends UiPrefField = UiPrefField> =
  | { ok: true; token: string; value: PersistedUi[F] }
  | { ok: false };

function readPrefSnapshot<F extends UiPrefField>(field: F, legacyRead?: StorageReadResult): PrefReadSnapshot<F> {
  const keyRead = readStorageItemResult(UI_PREF_KEYS[field]);
  if (!keyRead.ok) return { ok: false };
  if (keyRead.value !== null) {
    const value = parsePrefKeyValue(field, keyRead.value);
    return { ok: true, token: JSON.stringify([keyRead.value, value]), value };
  }
  const legacyResult = legacyRead ?? readStorageItemResult(UI_STORAGE_KEY);
  if (!legacyResult.ok) return { ok: false };
  const legacy = parsePersistedUi(legacyResult.value);
  const value = legacy[field];
  return { ok: true, token: JSON.stringify([null, value]), value };
}

function loadPrefFieldWithFallback<F extends UiPrefField>(field: F, legacyFallback: PersistedUi): PersistedUi[F] {
  const keyRead = readStorageItemResult(UI_PREF_KEYS[field]);
  if (!keyRead.ok || keyRead.value === null) return legacyFallback[field];
  return parsePrefKeyValue(field, keyRead.value);
}

export function loadPersistedUi(): PersistedUi {
  const legacyRead = readStorageItemResult(UI_STORAGE_KEY);
  const legacy = legacyRead.ok ? parsePersistedUi(legacyRead.value) : defaultPersistedUi();
  return {
    guildTheme: loadPrefFieldWithFallback("guildTheme", legacy),
    lightingMood: loadPrefFieldWithFallback("lightingMood", legacy),
    reduceMotionOverride: loadPrefFieldWithFallback("reduceMotionOverride", legacy),
    graphicsQuality: loadPrefFieldWithFallback("graphicsQuality", legacy),
    enterToSend: loadPrefFieldWithFallback("enterToSend", legacy),
    idleWanderingEnabled: loadPrefFieldWithFallback("idleWanderingEnabled", legacy),
    showSpeechBubbles: loadPrefFieldWithFallback("showSpeechBubbles", legacy),
    showNameplates: loadPrefFieldWithFallback("showNameplates", legacy),
    showMinimap: loadPrefFieldWithFallback("showMinimap", legacy),
    inspectorWidthPx: loadPrefFieldWithFallback("inspectorWidthPx", legacy),
    minimapOpen: loadPrefFieldWithFallback("minimapOpen", legacy),
    hoverTipDelayMs: loadPrefFieldWithFallback("hoverTipDelayMs", legacy),
    interfaceScale: loadPrefFieldWithFallback("interfaceScale", legacy),
    devWalkOnDrop: loadPrefFieldWithFallback("devWalkOnDrop", legacy),
  };
}

/**
 * Per-preference baseline token captured when `localStorage.setItem` throws so subsequent `storage`
 * events that re-read the exact same unchanged stored value do not erase a session-only local choice.
 * A `null` entry records a write failure that occurred while reads were also unavailable.
 */
const failedWriteBaselines = new Map<UiPrefField, string | null>();

const ALL_PREF_FIELDS: readonly UiPrefField[] = [
  "guildTheme",
  "lightingMood",
  "reduceMotionOverride",
  "graphicsQuality",
  "enterToSend",
  "idleWanderingEnabled",
  "showSpeechBubbles",
  "showNameplates",
  "showMinimap",
  "inspectorWidthPx",
  "minimapOpen",
  "hoverTipDelayMs",
  "interfaceScale",
  "devWalkOnDrop",
];

function persistExplicitPref(field: UiPrefField, value: string): void {
  try {
    if (typeof window === "undefined") return;
    window.localStorage.setItem(UI_PREF_KEYS[field], value);
    failedWriteBaselines.delete(field);
  } catch {
    // Storage unavailable or write-denied: preserve session-only preference against unchanged live reads.
    const snapshot = readPrefSnapshot(field);
    if (snapshot.ok) {
      failedWriteBaselines.set(field, snapshot.token);
    } else if (!failedWriteBaselines.has(field)) {
      failedWriteBaselines.set(field, null);
    }
  }
}

/** Reset recorded failed-write baselines (for isolated unit tests). */
export function clearUiFailedWriteBaselines(): void {
  failedWriteBaselines.clear();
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

export const useUiStore = create<UiStore>()((set) => ({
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
  setInspectorWidth: (px) => {
    const next = Math.round(px);
    set({ inspectorWidthPx: next });
    persistExplicitPref("inspectorWidthPx", String(next));
  },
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
  toggleMinimap: () =>
    set((state) => {
      const next = !state.minimapOpen;
      persistExplicitPref("minimapOpen", next ? "true" : "false");
      return { minimapOpen: next };
    }),
  setGuildTheme: (theme) => {
    set({ guildTheme: theme });
    persistExplicitPref("guildTheme", theme);
  },
  setLightingMood: (mood) => {
    set({ lightingMood: mood });
    persistExplicitPref("lightingMood", mood);
  },
  setReduceMotionOverride: (override) => {
    set({ reduceMotionOverride: override });
    persistExplicitPref("reduceMotionOverride", motionPreferenceOf(override));
  },
  setGraphicsQuality: (quality) => {
    set({ graphicsQuality: quality });
    persistExplicitPref("graphicsQuality", quality);
  },
  setEnterToSend: (enabled) => {
    set({ enterToSend: enabled });
    persistExplicitPref("enterToSend", enabled ? "true" : "false");
  },
  setIdleWanderingEnabled: (value) => {
    set({ idleWanderingEnabled: value });
    persistExplicitPref("idleWanderingEnabled", String(value));
  },
  setShowSpeechBubbles: (value) => {
    set({ showSpeechBubbles: value });
    persistExplicitPref("showSpeechBubbles", String(value));
  },
  setShowNameplates: (value) => {
    set({ showNameplates: value });
    persistExplicitPref("showNameplates", value);
  },
  setShowMinimap: (value) => {
    set({ showMinimap: value });
    persistExplicitPref("showMinimap", String(value));
  },
  setHoverTipDelayMs: (ms) => {
    const clamped = clampHoverTipDelayMs(ms);
    set({ hoverTipDelayMs: clamped });
    persistExplicitPref("hoverTipDelayMs", String(clamped));
  },
  setInterfaceScale: (percent) => {
    const clamped = clampInterfaceScale(percent);
    set({ interfaceScale: clamped });
    persistExplicitPref("interfaceScale", String(clamped));
  },
  setDevWalkOnDrop: (enabled) => {
    const next = DEV_TOGGLES_ENABLED && enabled;
    set({ devWalkOnDrop: next });
    persistExplicitPref("devWalkOnDrop", next ? "true" : "false");
  },
  setMobileTab: (tab) => set({ mobileTab: tab }),
  setCompanionUnlocked: (unlocked) => set(unlocked ? { companionUnlocked: true, companionLockPreview: false } : { companionUnlocked: false }),
  setCompanionLockPreview: (locked) => set(locked ? { companionLockPreview: true, companionUnlocked: false } : { companionLockPreview: false }),
}));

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

/** Re-read live localStorage for a changed key (or all keys on clear/legacy) without echoing a write back. */
export function syncUiStoreFromLiveStorage(changedKey: string | null = null): void {
  const fields: readonly UiPrefField[] =
    changedKey === null || changedKey === UI_STORAGE_KEY
      ? ALL_PREF_FIELDS
      : (() => {
          const single = fieldForPrefKey(changedKey);
          return single ? [single] : [];
        })();
  if (fields.length === 0) return;

  let cachedLegacyRead: StorageReadResult | undefined;
  const getLegacyRead = (): StorageReadResult => {
    if (cachedLegacyRead === undefined) {
      cachedLegacyRead = readStorageItemResult(UI_STORAGE_KEY);
    }
    return cachedLegacyRead;
  };

  const patch: Partial<Record<UiPrefField, PersistedUi[UiPrefField]>> = {};
  let hasUpdate = false;
  for (const field of fields) {
    // Single read snapshot per pref; unavailable reads never clear baselines or reset local choices.
    const keyRead = readStorageItemResult(UI_PREF_KEYS[field]);
    if (!keyRead.ok) continue;

    let live: PrefReadSnapshot;
    if (keyRead.value !== null) {
      const value = parsePrefKeyValue(field, keyRead.value);
      live = { ok: true, token: JSON.stringify([keyRead.value, value]), value };
    } else {
      const legacyRead = getLegacyRead();
      if (!legacyRead.ok) continue;
      const legacy = parsePersistedUi(legacyRead.value);
      const value = legacy[field];
      live = { ok: true, token: JSON.stringify([null, value]), value };
    }

    if (failedWriteBaselines.has(field)) {
      const baseline = failedWriteBaselines.get(field);
      if (baseline !== null && live.token === baseline) {
        // Live storage still holds the same value present when our write failed: preserve session-only choice.
        continue;
      }
      failedWriteBaselines.delete(field);
    }
    patch[field] = live.value;
    hasUpdate = true;
  }
  if (!hasUpdate) return;
  useUiStore.setState(patch as Partial<PersistedUi>);
}

/** Subscribe to cross-tab `storage` events so theme, mood, and UI preferences stay in sync live. */
export function attachUiStorageSync(): () => void {
  if (typeof window === "undefined" || typeof window.addEventListener !== "function") {
    return () => {};
  }
  const onStorage = (event: StorageEvent): void => {
    if (event.key !== null && event.key !== UI_STORAGE_KEY && fieldForPrefKey(event.key) === null) return;
    try {
      if (event.storageArea && event.storageArea !== window.localStorage) return;
    } catch {
      return;
    }
    syncUiStoreFromLiveStorage(event.key);
  };
  window.addEventListener("storage", onStorage);
  return () => {
    window.removeEventListener("storage", onStorage);
  };
}

attachUiStorageSync();
