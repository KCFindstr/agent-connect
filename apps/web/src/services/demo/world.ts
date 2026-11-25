/** Mutable in-memory world backing the local sandbox (fresh deep copies of every seed). */
import type {
  CampusSnapshot,
  CommandCatalog,
  DeviceGrant,
  ProjectId,
  RewardEvent,
  SeatId,
  StandingGrant,
} from "@agc/shared-types";

import type { BuildUndoEntry, ChatThreads, FourLedgersSnapshot, GuildSettings, WhiteboardSnapshot } from "../types";
import { DEMO_EPOCH, nowIso } from "./constants";
import { seedObjects, seedProjects, seedSeats, seedTiles } from "./seedCampus";
import { seedChatThreads } from "./seedChat";
import { seedCommandCatalogs } from "./seedCommands";
import { seedDevices, seedLedgers, seedRewardEvents, seedStandingGrants } from "./seedLedgers";
import { seedRuntimes } from "./seedRuntimes";
import { seedWhiteboards } from "./seedWhiteboard";

export interface DemoWorld {
  snapshot: CampusSnapshot;
  chat: ChatThreads;
  catalogs: Record<SeatId, CommandCatalog>;
  whiteboards: Record<ProjectId, WhiteboardSnapshot>;
  ledgers: FourLedgersSnapshot;
  rewardEvents: RewardEvent[];
  settings: GuildSettings;
  devices: DeviceGrant[];
  grants: StandingGrant[];
  undoStack: BuildUndoEntry[];
}

export const DEMO_SETTINGS: GuildSettings = {
  locale: "en",
  reduceMotion: false,
  creativeUnlockAll: false,
  keepAwakeOnAc: true,
  defaultApprovalMode: "manual",
  defaultAutonomyMode: "work_focused",
  defaultCollaborationMode: "guild_swarm",
  remoteApprovalPolicy: "low_and_medium_only",
  allowWorldLookScreenshots: false,
  wakeDebounceSeconds: 30,
  defaultCausalWakeBudget: 6,
};

export function createDemoWorld(): DemoWorld {
  return {
    snapshot: {
      daemonEpoch: DEMO_EPOCH,
      schemaVersion: 2,
      tiles: seedTiles(),
      objects: seedObjects(),
      projects: seedProjects(),
      seats: seedSeats(),
      runtimes: seedRuntimes(),
      generatedAt: nowIso(),
    },
    chat: seedChatThreads(),
    catalogs: seedCommandCatalogs(),
    whiteboards: seedWhiteboards(),
    ledgers: seedLedgers(),
    rewardEvents: seedRewardEvents(),
    settings: { ...DEMO_SETTINGS },
    devices: seedDevices(),
    grants: seedStandingGrants(),
    undoStack: [],
  };
}

/** Deep, structured-clone-safe copy so callers never alias sandbox state. */
export function cloneOut<T>(value: T): T {
  return structuredClone(value);
}
