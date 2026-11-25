/**
 * Transport selection, hydration, and the push-event reducer.
 *
 * Snapshot ordering (P1-15): transports already coalesce and generation-fence their own refreshes;
 * the store additionally drops any snapshot from an older `daemonEpoch` and, on an epoch change,
 * forgets epoch-bound approval views (their challenge tokens and digests belong to the old daemon).
 */
import type { CampusSnapshot } from "@agc/shared-types";

import type { DaemonClient, DaemonClientEvent } from "../../services";
import { connectDaemonClient, playChime, randomId, toDaemonClientError } from "../../services";
import { collectPendingApprovals, countPendingApprovals } from "../selectors";
import type { GuildGet, GuildSet } from "./support";
import { getClient, installClient, mergeThreads, reportError, settle, upsertThreadEntry } from "./support";
import type { GuildConnectionActions } from "./types";

let inflightHydration: Promise<void> | null = null;

async function settleEach<K extends string, V>(keys: readonly K[], load: (key: K) => Promise<V>): Promise<Record<K, V>> {
  const results = await Promise.all(keys.map(async (key) => [key, await settle<V | null>(load(key), null)] as const));
  const record = {} as Record<K, V>;
  for (const [key, value] of results) if (value !== null) record[key] = value;
  return record;
}

export function createConnectionActions(set: GuildSet, get: GuildGet): GuildConnectionActions {
  const applySnapshot = (snapshot: CampusSnapshot): void => {
    const current = get().snapshot;
    if (current && snapshot.daemonEpoch < current.daemonEpoch) return;
    const epochChanged = current !== null && snapshot.daemonEpoch !== current.daemonEpoch;
    const previousPending = countPendingApprovals(current);
    const pendingIds = new Set(collectPendingApprovals(snapshot).map((approval) => approval.approvalId));
    set((state) => {
      const approvalPayloads = epochChanged ? {} : { ...state.approvalPayloads };
      for (const approvalId of Object.keys(approvalPayloads)) if (!pendingIds.has(approvalId)) delete approvalPayloads[approvalId];
      return { snapshot, approvalPayloads, orphanedProjects: snapshot.projects.filter((pod) => pod.orphanedAt !== null) };
    });
    if (get().hydration === "ready" && countPendingApprovals(snapshot) > previousPending) playChime("approval");
  };

  const refetchSnapshot = async (): Promise<void> => {
    applySnapshot(await getClient().getCampusSnapshot());
  };

  const applyClientEvent = (event: DaemonClientEvent): void => {
    switch (event.kind) {
      case "snapshot":
        applySnapshot(event.snapshot);
        return;
      case "snapshot_stale":
        void settle(get().hydration === "ready" ? refetchSnapshot() : Promise.resolve(), undefined);
        return;
      case "connection":
        set({ connectionState: event.state });
        return;
      case "chat_upsert":
        set((state) => ({ chatByThread: upsertThreadEntry(state.chatByThread, event.threadKey, event.entry) }));
        return;
      case "whiteboard":
        set((state) => ({
          whiteboardsByProject: { ...state.whiteboardsByProject, [event.snapshot.projectId]: event.snapshot },
        }));
        return;
      case "ledgers":
        set((state) => ({ ledgers: { ...event.ledgers, rewardEvents: state.ledgers?.rewardEvents ?? [] } }));
        return;
      case "activity":
        set((state) => {
          const activityHints = { ...state.activityHints };
          if (event.hint) activityHints[event.seatId] = event.hint;
          else delete activityHints[event.seatId];
          return { activityHints };
        });
        return;
      case "agent_exchange":
        set((state) => ({
          pendingPaperAirplanes: [
            ...state.pendingPaperAirplanes,
            { id: randomId("plane"), fromSeatId: event.fromSeatId, toSeatId: event.toSeatId },
          ],
        }));
        return;
      case "chime":
        playChime(event.chime);
        return;
    }
  };

  /** Load every surface over `client`; an expired Companion session parks the store at `unauthorized`. */
  const loadAll = async (client: DaemonClient): Promise<void> => {
    let snapshot: CampusSnapshot;
    try {
      snapshot = await client.getCampusSnapshot();
    } catch (error) {
      if (toDaemonClientError(error).code === "UNAUTHORIZED") {
        set({ hydration: "idle", connectionState: "unauthorized" });
        return;
      }
      throw error;
    }
    applySnapshot(snapshot);
    const [chat, settings, ledgers, rewardEvents, companionDevices, standingGrants] = await Promise.all([
      settle(client.getChatThreads(), {}),
      settle(client.getSettings(), null),
      settle(client.getFourLedgers(), null),
      settle(client.listRewardEvents(), []),
      settle(client.listDevices(), []),
      settle(client.listStandingGrants(), []),
    ]);
    const [commandCatalogsBySeat, whiteboardsByProject] = await Promise.all([
      settleEach(snapshot.seats.map((seat) => seat.seatId), (seatId) => client.listCommands(seatId)),
      settleEach(snapshot.projects.map((pod) => pod.id), (projectId) => client.getWhiteboardSnapshot(projectId)),
    ]);
    set((state) => ({
      chatByThread: mergeThreads(chat, state.chatByThread),
      settings,
      ledgers: ledgers ? { ...ledgers, rewardEvents } : null,
      companionDevices,
      standingGrants,
      commandCatalogsBySeat,
      whiteboardsByProject: { ...whiteboardsByProject, ...state.whiteboardsByProject },
      hydration: "ready",
      // A Companion socket only reports `connected` after its authenticated `hello`.
      connectionState:
        state.connectionState === "unauthorized" ? (client.mode === "companion" ? "reconnecting" : "connected") : state.connectionState,
    }));
  };

  const runHydration = async (options?: Parameters<GuildConnectionActions["hydrate"]>[0]): Promise<void> => {
    set({ hydration: "loading" });
    try {
      const client = await connectDaemonClient(options);
      installClient(client, (event) => get().applyClientEvent(event));
      set({
        transportMode: client.mode,
        capabilities: client.capabilities,
        connectionState: client.mode === "companion" ? "reconnecting" : "connected",
      });
      await loadAll(client);
    } catch (error) {
      set({ hydration: "error", connectionState: "offline" });
      reportError(error);
    }
  };

  return {
    hydrate: (options) => {
      if (get().hydration === "ready") return Promise.resolve();
      inflightHydration ??= runHydration(options).finally(() => {
        inflightHydration = null;
      });
      return inflightHydration;
    },
    rehydrate: async () => {
      const client = getClient();
      set(client.mode === "companion" ? { hydration: "loading", connectionState: "reconnecting" } : { hydration: "loading" });
      try {
        await loadAll(client);
        client.resume();
      } catch (error) {
        set({ hydration: "error" });
        reportError(error);
      }
    },
    setSnapshot: applySnapshot,
    applyClientEvent,
  };
}
