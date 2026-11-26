/**
 * Guild domain store: transport, campus snapshot, chat threads, whiteboards, the four ledgers,
 * command catalogs, settings, Companion grants, campus effect queues, and every async action
 * routed through the unified `DaemonClient`.
 */
import { create } from "zustand";

import { NO_TRANSPORT_CAPABILITIES } from "../services";

import { createAdminActions } from "./guild/adminActions";
import { createBuildActions } from "./guild/buildActions";
import { createChatActions } from "./guild/chatActions";
import { createConnectionActions } from "./guild/connectionActions";
import { createPodActions } from "./guild/podActions";
import { createSeatActions } from "./guild/seatActions";
import type { GuildDataState, GuildStore } from "./guild/types";

export const INITIAL_GUILD_DATA: GuildDataState = {
  hydration: "idle",
  transportMode: "demo",
  sessionGen: 0,
  confirmedEpoch: null,
  capabilities: NO_TRANSPORT_CAPABILITIES,
  connectionState: "reconnecting",
  snapshot: null,
  chatByThread: {},
  whiteboardsByProject: {},
  ledgers: null,
  localRewardEvents: [],
  commandCatalogsBySeat: {},
  settings: null,
  confirmedSettings: null,
  remoteApprovalPolicy: null,
  requireStepUpForHighRisk: null,
  companionPodFields: {},
  companionDevices: [],
  standingGrants: [],
  orphanedProjects: [],
  activityHints: {},
  mentionTarget: null,
  pendingPaperAirplanes: [],
  pendingCelebrations: [],
  approvalPayloads: {},
  terminalLeases: {},
  buildHistory: [],
  redoStack: [],
  savingProjectCounts: {},
  pendingFoundedPod: null,
};

export const useGuildStore = create<GuildStore>()((set, get) => ({
  ...INITIAL_GUILD_DATA,
  ...createConnectionActions(set, get),
  ...createChatActions(set, get),
  ...createSeatActions(set, get),
  ...createPodActions(set, get),
  ...createBuildActions(set, get),
  ...createAdminActions(set, get),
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
