/**
 * Guild domain store: transport, campus snapshot, chat threads, whiteboards, the four ledgers,
 * command catalogs, settings, Companion devices, campus effect queues, and every async action
 * routed through the unified `DaemonClient`.
 */
import { create } from "zustand";

import { NO_TRANSPORT_CAPABILITIES } from "../services";

import { createAdminActions } from "./guild/adminActions";
import { createBuildActions } from "./guild/buildActions";
import { BuildOverlay } from "./guild/buildOverlay";
import { createChatActions } from "./guild/chatActions";
import { createConnectionActions } from "./guild/connectionActions";
import { createPodActions } from "./guild/podActions";
import { createSeatActions } from "./guild/seatActions";
import { SettingsOverlay } from "./guild/support";
import type { GuildDataState, GuildStore } from "./guild/types";

export const INITIAL_GUILD_DATA: GuildDataState = {
  hydration: "idle",
  transportMode: "demo",
  sessionGen: 0,
  contentGen: 0,
  confirmedEpoch: null,
  capabilities: NO_TRANSPORT_CAPABILITIES,
  connectionState: "reconnecting",
  snapshot: null,
  chatByThread: {},
  chatCursorByThread: {},
  loadingOlderByThread: {},
  pendingSubmitByThread: {},
  whiteboardsByProject: {},
  ledgers: null,
  localRewardEvents: [],
  commandCatalogsBySeat: {},
  settings: null,
  confirmedSettings: null,
  setupState: null,
  remoteApprovalPolicy: null,
  requireStepUpForHighRisk: null,
  companionDevices: [],
  orphanedProjects: [],
  activityHints: {},
  mentionTarget: null,
  pendingPaperAirplanes: [],
  pendingCelebrations: [],
  approvalPayloads: {},
  buildHistory: [],
  redoStack: [],
  buildSfx: null,
  savingProjectCounts: {},
  pendingFoundedPod: null,
};

/** Room edits shown before the daemon answers; the snapshot path and the build actions share it. */
const buildOverlay = new BuildOverlay();
/** Optimistic settings patches shared between `adminActions` and incoming `settings` sync events. */
const settingsOverlay = new SettingsOverlay();

export const useGuildStore = create<GuildStore>()((set, get) => ({
  ...INITIAL_GUILD_DATA,
  ...createConnectionActions(set, get, buildOverlay, settingsOverlay),
  ...createChatActions(set, get),
  ...createSeatActions(set, get),
  ...createPodActions(set, get),
  ...createBuildActions(set, get, buildOverlay),
  ...createAdminActions(set, get, settingsOverlay),
}));

export type {
  ApprovalDecisionInput,
  ApprovalDecisionResult,
  BuildHistoryEntry,
  GuildDataState,
  GuildStore,
  HydrationState,
  PaperAirplaneRequest,
  RewardInput,
} from "./guild/types";
