/** Mutable in-memory world backing the local sandbox (fresh deep copies of every seed). */
import type {
  ActivityWireEntry,
  CampusSnapshot,
  CommandCatalog,
  DeviceGrant,
  ProjectId,
  ProjectPod,
  SeatId,
} from "@acr/shared-types";

import type { Locale } from "../../i18n";
import { useLocaleStore } from "../../i18n";
import type { WorkspaceRepoFacts } from "../projectWorkspaces";
import { deriveProjectWorkspace } from "../projectWorkspaces";
import type { BuildUndoEntry, ChatEntry, ChatThreads, FourLedgersSnapshot, GuildSettings, WhiteboardSnapshot } from "../types";
import { DEMO_ART_BRANCH, DEMO_BRANCH, DEMO_EPOCH, POD_ART, POD_CORE, nowIso } from "./constants";
import { relocalizeDemoActivity, seedDemoActivity } from "./activity";
import { syncDemoScheduledWakes } from "./autoWake";
import { seedObjects, seedProjects, seedSeats, seedTiles, seedWalls } from "./seedCampus";
import { seedChatThreads } from "./seedChat";
import { seedCommandCatalogs } from "./seedCommands";
import { createDemoCoinEconomy, type DemoCoinEconomy } from "./coins";
import { seedDevices, seedLedgers } from "./seedLedgers";
import { seedRuntimes } from "./seedRuntimes";
import { seedWhiteboards } from "./seedWhiteboard";

/** Seeded project fields the sandbox re-localizes on a locale switch until the user edits them. */
export type SeedLocalizedProjectField = "name";

export interface DemoWorld {
  snapshot: CampusSnapshot;
  chat: ChatThreads;
  catalogs: Record<SeatId, CommandCatalog>;
  whiteboards: Record<ProjectId, WhiteboardSnapshot>;
  /**
   * Highest Whiteboard seq handed out per project, as the daemon's sequence: never reused, even after
   * a retraction (an undone treat) removes the newest post. Seeded from each seeded board's highest seq.
   */
  whiteboardSeqs: Map<ProjectId, number>;
  ledgers: FourLedgersSnapshot;
  coins: DemoCoinEconomy;
  activity: ActivityWireEntry[];
  settings: GuildSettings;
  devices: DeviceGrant[];
  undoStack: BuildUndoEntry[];
  /** Prior `orphanedAt` timestamps per `undoId` so Demo undo restores exact project orphan state (P2 #4). */
  undoOrphanedSnapshots: Map<string, Readonly<Record<ProjectId, string | null>>>;
  /** Seeded project fields the user has edited: user-owned from then on, never re-localized again. */
  userOwnedProjectFields: Map<ProjectId, Set<SeedLocalizedProjectField>>;
}

export const DEMO_SETTINGS: GuildSettings = {
  locale: "en",
  reduceMotion: false,
  creativeUnlockAll: false,
  keepAwakeOnAc: true,
  defaultApprovalMode: "manual",
  defaultAutonomyMode: "living",
  defaultCollaborationMode: "guild_swarm",
  remoteApprovalPolicy: "low_and_medium_only",
  allowWorldLookScreenshots: false,
  scopeAgentsToProjects: true,
  wakeDebounceSeconds: 5,
  activityRetention: 20_000,
  usageRetentionDays: 0,
  defaultModels: {},
  preferredUserName: "",
  stayAwakeMinutes: 15,
};

/** Seeded branches for the starter pods; freshly founded pods start on `main`. */
const DEMO_GIT_BRANCHES: Readonly<Record<ProjectId, string>> = { [POD_CORE]: DEMO_BRANCH, [POD_ART]: DEMO_ART_BRANCH };
const DEFAULT_BRANCH = "main";

/** The branch a demo pod's repository starts on. */
export function demoGitBranch(projectId: ProjectId): string {
  return DEMO_GIT_BRANCHES[projectId] ?? DEFAULT_BRANCH;
}

/**
 * Simulated host repository facts: Hybrid-Isolated pods give every live seat its own worktree; shared
 * modes keep one main checkout plus a scratch worktree per seat that is mid-turn.
 */
function demoRepoFacts(world: DemoWorld, pod: ProjectPod): WorkspaceRepoFacts {
  if (pod.repoPath === null) return { gitBranch: null, activeWorktreeCount: 0 };
  if (!pod.useWorktrees) {
    return { gitBranch: demoGitBranch(pod.id), activeWorktreeCount: 0 };
  }
  const seats = world.snapshot.seats.filter((seat) => seat.projectId === pod.id && seat.lifecycleState !== "retired");
  const busy = seats.filter((seat) => world.snapshot.runtimes.some((runtime) => runtime.seatId === seat.seatId && runtime.activeOperation !== null));
  const activeWorktreeCount =
    pod.collaborationMode === "hybrid_isolated" ? seats.length : seats.length > 0 ? 1 + busy.length : 0;
  return { gitBranch: demoGitBranch(pod.id), activeWorktreeCount };
}

/**
 * Recompute every pod's `ProjectWorkspaceSummary` from the live projects, seats, boards, and ledgers,
 * and each seat's next scheduled wake (both are derived on every snapshot read, like the daemon).
 */
export function syncProjectWorkspaces(world: DemoWorld, now: number = Date.now()): void {
  const sources = { snapshot: world.snapshot, whiteboards: world.whiteboards, usageSamples: world.ledgers.usageSamples, now };
  world.snapshot = {
    ...world.snapshot,
    projectWorkspaces: world.snapshot.projects.map((pod) => deriveProjectWorkspace(pod, sources, demoRepoFacts(world, pod))),
  };
  syncDemoScheduledWakes(world, now);
}

export function createDemoWorld(locale: Locale = useLocaleStore.getState().locale): DemoWorld {
  const tiles = seedTiles();
  const walls = seedWalls();
  const objects = seedObjects(locale);
  const whiteboards = seedWhiteboards(locale);
  const world: DemoWorld = {
    snapshot: {
      daemonEpoch: DEMO_EPOCH,
      schemaVersion: 2,
      tiles,
      walls,
      objects,
      projects: seedProjects(locale),
      seats: seedSeats(locale),
      runtimes: seedRuntimes(locale),
      seatPersonas: {},
      healthProblems: [],
      generatedAt: nowIso(),
    },
    chat: seedChatThreads(locale),
    catalogs: seedCommandCatalogs(locale),
    whiteboards,
    whiteboardSeqs: new Map(
      Object.values(whiteboards).map((board) => [
        board.projectId,
        Math.max(0, ...board.guildPosts.map((post) => post.seq), ...board.nativeProjectionPosts.map((post) => post.seq)),
      ]),
    ),
    ledgers: seedLedgers(),
    activity: seedDemoActivity(locale),
    settings: { ...DEMO_SETTINGS, locale },
    devices: seedDevices(locale),
    undoStack: [],
    undoOrphanedSnapshots: new Map(),
    userOwnedProjectFields: new Map(),
    coins: createDemoCoinEconomy(objects, undefined, tiles, walls),
  };
  syncProjectWorkspaces(world);
  return world;
}

/** Record that the user changed a seeded project field, so locale switches leave it as typed. */
export function markProjectFieldUserOwned(world: DemoWorld, projectId: ProjectId, field: SeedLocalizedProjectField): void {
  const owned = world.userOwnedProjectFields.get(projectId) ?? new Set<SeedLocalizedProjectField>();
  owned.add(field);
  world.userOwnedProjectFields.set(projectId, owned);
}

function isSeedOwned(world: DemoWorld, projectId: ProjectId, field: SeedLocalizedProjectField): boolean {
  return !world.userOwnedProjectFields.get(projectId)?.has(field);
}

/**
 * Re-localize all seeded items in-place when the user switches locale (`en` <-> `zh-CN`),
 * preserving live state (resolved approvals, user messages, new quests/pods, settings) and every
 * seeded field the user has since edited (a renamed starter pod keeps its name across switches).
 */
export function relocalizeDemoWorld(world: DemoWorld, locale: Locale): ChatEntry[][] {
  const nextObjects = new Map(seedObjects(locale).map((item) => [item.id, item]));
  const nextProjects = new Map(seedProjects(locale).map((item) => [item.id, item]));
  const nextSeats = new Map(seedSeats(locale).map((item) => [item.seatId, item]));
  const nextRuntimes = new Map(seedRuntimes(locale).map((item) => [item.seatId, item]));
  const nextChat = seedChatThreads(locale);
  const nextBoards = seedWhiteboards(locale);
  const nextDevices = new Map(seedDevices(locale).map((item) => [item.deviceId, item]));

  world.snapshot = {
    ...world.snapshot,
    objects: world.snapshot.objects.map((object) => {
      const seeded = nextObjects.get(object.id);
      return seeded ? { ...object, metadata: { ...object.metadata, label: seeded.metadata.label } } : object;
    }),
    projects: world.snapshot.projects.map((pod) => {
      const seeded = nextProjects.get(pod.id);
      return seeded && isSeedOwned(world, pod.id, "name") ? { ...pod, name: seeded.name } : pod;
    }),
    seats: world.snapshot.seats.map((seat) => {
      const seeded = nextSeats.get(seat.seatId);
      return seeded ? { ...seat, displayName: seeded.displayName } : seat;
    }),
    runtimes: world.snapshot.runtimes.map((runtime) => {
      const seeded = nextRuntimes.get(runtime.seatId);
      if (!seeded) return runtime;
      const seededApprovals = new Map(seeded.pendingApprovals.map((item) => [item.approvalId, item]));
      const seededChildren = new Map(seeded.subagents.map((item) => [item.childId, item]));
      return {
        ...runtime,
        activeTaskList:
          runtime.activeTaskList && seeded.activeTaskList?.turnId === runtime.activeTaskList.turnId
            ? { ...runtime.activeTaskList, items: seeded.activeTaskList.items }
            : runtime.activeTaskList,
        backgroundTasks: runtime.backgroundTasks?.map((task) => {
          const localized = seeded.backgroundTasks?.find((candidate) => candidate.taskId === task.taskId);
          return localized ? { ...task, title: localized.title } : task;
        }),
        activeOperation:
          runtime.activeOperation && seeded.activeOperation && runtime.activeOperation.opId === seeded.activeOperation.opId
            ? { ...runtime.activeOperation, summary: seeded.activeOperation.summary }
            : runtime.activeOperation,
        pendingApprovals: runtime.pendingApprovals.map((approval) => {
          const localized = seededApprovals.get(approval.approvalId);
          if (!localized) return approval;
          return {
            ...approval,
            title: localized.title,
            offeredChoices: localized.offeredChoices,
            questions: localized.questions,
            requestPayload: localized.requestPayload,
            canonicalPayload: localized.canonicalPayload,
            payloadByteLen: localized.payloadByteLen,
            canonicalActionDigest: localized.canonicalActionDigest,
          };
        }),
        subagents: runtime.subagents.map((child) => {
          const localized = seededChildren.get(child.childId);
          if (!localized) return child;
          return {
            ...child,
            nickname: localized.nickname,
            roleLabel: localized.roleLabel,
            statusLabel: localized.statusLabel,
          };
        }),
      };
    }),
    generatedAt: nowIso(),
  };

  const updatedEntriesByThread: ChatEntry[][] = [];
  for (const [threadKey, seededEntries] of Object.entries(nextChat)) {
    const existing = world.chat[threadKey];
    if (!existing) continue;
    const byId = new Map(seededEntries.map((entry) => [entry.id, entry]));
    const changed: ChatEntry[] = [];
    world.chat[threadKey] = existing.map((entry) => {
      const localized = byId.get(entry.id);
      if (!localized) return entry;
      const merged = { ...localized, createdAt: entry.createdAt };
      changed.push(merged);
      return merged;
    });
    if (changed.length > 0) updatedEntriesByThread.push(changed);
  }

  for (const [projectId, seededBoard] of Object.entries(nextBoards)) {
    const existing = world.whiteboards[projectId];
    if (!existing) continue;
    const guildById = new Map(seededBoard.guildPosts.map((item) => [item.postId, item]));
    const nativeById = new Map(seededBoard.nativeProjectionPosts.map((item) => [item.postId, item]));
    const tasksById = new Map(seededBoard.tasks.map((item) => [item.taskId, item]));
    const artifactsById = new Map(seededBoard.artifacts.map((item) => [item.artifactId, item]));
    world.whiteboards[projectId] = {
      ...existing,
      guildPosts: existing.guildPosts.map((post) => {
        const localized = guildById.get(post.postId);
        if (!localized) return post;
        // A seeded notice carries the user's (seeded, localized) note in its metadata.
        const notice = localized.notice ? { notice: localized.notice } : {};
        return { ...post, authorLabel: localized.authorLabel, contentMd: localized.contentMd, ...notice };
      }),
      nativeProjectionPosts: existing.nativeProjectionPosts.map((post) => {
        const localized = nativeById.get(post.postId);
        return localized ? { ...post, authorLabel: localized.authorLabel, contentMd: localized.contentMd } : post;
      }),
      tasks: existing.tasks.map((task) => {
        const localized = tasksById.get(task.taskId);
        return localized ? { ...task, title: localized.title, descriptionMd: localized.descriptionMd } : task;
      }),
      artifacts: existing.artifacts.map((artifact) => {
        const localized = artifactsById.get(artifact.artifactId);
        return localized ? { ...artifact, title: localized.title } : artifact;
      }),
    };
  }

  world.catalogs = seedCommandCatalogs(locale);
  world.activity = relocalizeDemoActivity(world.activity, locale);
  world.devices = world.devices.map((device) => {
    const localized = nextDevices.get(device.deviceId);
    return localized ? { ...device, label: localized.label } : device;
  });
  world.settings = { ...world.settings, locale };
  return updatedEntriesByThread;
}

/** Deep, structured-clone-safe copy so callers never alias sandbox state. */
export function cloneOut<T>(value: T): T {
  return structuredClone(value);
}
