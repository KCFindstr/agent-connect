/** Keeps the persona library and the daemon's stored personas in step while a campus is open. */
import type { SeatId } from "@acr/shared-types";
import { useEffect, useRef } from "react";

import { translateCurrent, useLocaleStore } from "../i18n";
import { toDaemonClientError } from "../services";
import { rejectionMessage } from "../services/errors";
import { useGuildStore } from "../stores";
import { getClient } from "../stores/guild/support";
import { playSound } from "../stores/soundChoices";
import { pushToast } from "../ui";
import {
  CustomPersonaSyncController,
  PERSONA_SYNC_KEY_PREFIX,
  reconcileCustomPersonas,
  resolveCustomPersonaScopeKey,
  toWireCustomPersona,
} from "./customPersonaSync";
import type { CustomPersonaSyncError, CustomPersonaTransport } from "./customPersonaSync";
import { PERSONA_LIMITS, parseCustomPersona, pickText } from "./personaModel";
import { adoptWorn, planPersonaUploads } from "./personaSync";
import {
  setActivePersonaCacheScope,
  setCustomPersonaPersistence,
  usePersonaStore,
} from "./personaStore";
import type { Persona } from "./types";

function reportCustomPersonaError(err: CustomPersonaSyncError): void {
  const reason = rejectionMessage(toDaemonClientError(err.error));
  if (err.kind === "storage") {
    pushToast({
      tone: "warning",
      title: translateCurrent("persona.sync.storageFailedTitle"),
      message: translateCurrent("persona.sync.storageFailedBody", { reason }),
    });
    return;
  }
  if (err.kind === "conflict") {
    const locale = useLocaleStore.getState().locale;
    const name = err.persona ? (pickText(err.persona.name, locale) || err.personaId) : err.personaId;
    pushToast({
      tone: "warning",
      title: translateCurrent("persona.sync.conflictTitle"),
      message: translateCurrent("persona.sync.conflictBody", { name, reason }),
    });
    playSound("error");
    return;
  }
  if (err.kind === "save") {
    const locale = useLocaleStore.getState().locale;
    const name = err.persona ? (pickText(err.persona.name, locale) || err.personaId) : err.personaId;
    pushToast({
      tone: "danger",
      title: translateCurrent("persona.sync.saveFailedTitle"),
      message: translateCurrent("persona.sync.saveFailedBody", { name, reason }),
    });
  } else {
    pushToast({
      tone: "danger",
      title: translateCurrent("persona.sync.deleteFailedTitle"),
      message: translateCurrent("persona.sync.deleteFailedBody", { reason }),
    });
  }
  playSound("error");
}

function tryGetClient(): CustomPersonaTransport | null {
  try {
    return getClient();
  } catch {
    return null;
  }
}

function extractServerCustoms(rawCustoms: readonly unknown[] | undefined): {
  customs: Persona[];
  revisions: Record<string, number>;
} {
  if (!Array.isArray(rawCustoms)) return { customs: [], revisions: {} };
  const serverCustoms: Persona[] = [];
  const revisions: Record<string, number> = Object.create(null) as Record<string, number>;
  for (const raw of rawCustoms) {
    const parsed = parseCustomPersona(raw);
    if (parsed && serverCustoms.length < PERSONA_LIMITS.customs) {
      serverCustoms.push(parsed);
      const rawRev = typeof raw === "object" && raw !== null && "revision" in raw
        ? (raw as { revision?: unknown }).revision
        : undefined;
      if (typeof rawRev === "number" && Number.isSafeInteger(rawRev) && rawRev >= 1) {
        revisions[parsed.id] = rawRev;
      }
    }
  }
  return { customs: serverCustoms, revisions };
}

/**
 * Reconciles `usePersonaStore` (`customs` AND `serverRevisions`/`conflicts`) atomically against the
 * controller's monotonic ACK view so delayed Guild snapshots on `onStateChange` / `storage` events
 * can never pair stale persona content with an advanced revision or resurrect a freshly ACKed delete.
 */
export function syncPersonaStoreFromCachedSnapshot(args: {
  controller: CustomPersonaSyncController;
  scopeKey: string;
  rawServerCustoms: readonly unknown[] | undefined;
}): void {
  const { controller, scopeKey, rawServerCustoms } = args;
  const { customs: snapCustoms, revisions: snapRevisions } = extractServerCustoms(rawServerCustoms);
  const view = controller.reconcileDisplayCustoms(scopeKey, snapCustoms, snapRevisions);
  const store = usePersonaStore.getState();
  store.syncCustomMetadata({
    scopeKey,
    hasAuthoritativeSnapshot: controller.hasAuthoritativeSnapshot(scopeKey),
    serverRevisions: view.serverRevisions,
    conflicts: controller.getConflictsForScope(scopeKey),
  });
  if (JSON.stringify(view.customs) !== JSON.stringify(store.customs)) {
    store.adopt({ customs: view.customs, seats: store.seats });
  }
}

export function usePersonaSync(): void {
  const snapshot = useGuildStore((state) => state.snapshot);
  const hydration = useGuildStore((state) => state.hydration);
  const confirmedEpoch = useGuildStore((state) => state.confirmedEpoch);
  const connectionState = useGuildStore((state) => state.connectionState);
  const transportMode = useGuildStore((state) => state.transportMode);
  const canStore = useGuildStore((state) => state.capabilities.seatPersona);
  const sessionGen = useGuildStore((state) => state.sessionGen);
  /** Settings load after the snapshot and reset on every reconnect: until they do, the user's
   *  name is unknown and planning would upload default-titled personas over the stored ones. */
  const settingsLoaded = useGuildStore((state) => state.settings !== null);
  const preferredUserName = useGuildStore((state) => state.settings?.preferredUserName ?? "");
  const customs = usePersonaStore((state) => state.customs);
  const seats = usePersonaStore((state) => state.seats);
  const pending = usePersonaStore((state) => state.pending);
  const pendingAvatarSeats = usePersonaStore((state) => state.pendingAvatarSeats);
  const inFlight = useRef<Set<SeatId>>(new Set());
  /** The last text sent for each seat, so a refused one is not sent again until it changes. */
  const sent = useRef<Map<SeatId, string>>(new Map());
  /** Persistent, DB-isolated controller; intentionally never cleared on `sessionGen` bumps. */
  const customControllerRef = useRef<CustomPersonaSyncController | null>(null);
  const scopeKeyRef = useRef<string | null>(null);
  if (customControllerRef.current === null) {
    customControllerRef.current = new CustomPersonaSyncController({
      onError: reportCustomPersonaError,
      onStateChange: () => {
        const activeScope = scopeKeyRef.current;
        const controller = customControllerRef.current;
        if (!controller) return;
        if (activeScope === null) {
          usePersonaStore.getState().syncCustomMetadata({
            scopeKey: null,
            hasAuthoritativeSnapshot: false,
            serverRevisions: {},
            conflicts: {},
          });
          return;
        }
        const latestSnapshot = useGuildStore.getState().snapshot;
        if (
          latestSnapshot &&
          Array.isArray(latestSnapshot.customPersonas) &&
          resolveCustomPersonaScopeKey(useGuildStore.getState().transportMode, latestSnapshot.storeId) === activeScope
        ) {
          syncPersonaStoreFromCachedSnapshot({
            controller,
            scopeKey: activeScope,
            rawServerCustoms: latestSnapshot.customPersonas,
          });
        } else {
          usePersonaStore.getState().syncCustomMetadata({
            scopeKey: activeScope,
            hasAuthoritativeSnapshot: controller.hasAuthoritativeSnapshot(activeScope),
            serverRevisions: controller.getServerRevisions(activeScope),
            conflicts: controller.getConflictsForScope(activeScope),
          });
        }
      },
    });
  }
  const customController = customControllerRef.current;
  const scopeKey = resolveCustomPersonaScopeKey(transportMode, snapshot?.storeId);
  scopeKeyRef.current = scopeKey;

  // Isolate the browser display cache strictly to the active SQLite store ID.
  useEffect(() => {
    setActivePersonaCacheScope(scopeKey);
  }, [scopeKey]);

  // React to cross-tab pending mutation writes/acknowledgements on the same SQLite store ID.
  useEffect(() => {
    if (typeof window === "undefined" || scopeKey === null) return;
    const onStorage = (event: StorageEvent): void => {
      if (event.key !== null && !event.key.startsWith(PERSONA_SYNC_KEY_PREFIX)) return;
      const latestSnapshot = useGuildStore.getState().snapshot;
      if (!latestSnapshot || resolveCustomPersonaScopeKey(useGuildStore.getState().transportMode, latestSnapshot.storeId) !== scopeKey) {
        return;
      }
      syncPersonaStoreFromCachedSnapshot({
        controller: customController,
        scopeKey,
        rawServerCustoms: latestSnapshot.customPersonas,
      });
    };
    window.addEventListener("storage", onStorage);
    return () => window.removeEventListener("storage", onStorage);
  }, [scopeKey, customController]);

  useEffect(() => {
    inFlight.current = new Set();
    sent.current = new Map();
    usePersonaStore.getState().settle(null);
  }, [sessionGen]);

  useEffect(() => {
    const client = tryGetClient();
    if (scopeKey !== null && client) {
      customController.setActiveContext({
        scopeKey,
        client,
        canStore,
        isConnected: connectionState === "connected",
      });
    } else {
      customController.setActiveContext(null);
    }

    if (!canStore) {
      setCustomPersonaPersistence(null);
      return;
    }

    if (scopeKey === null) {
      usePersonaStore.getState().syncCustomMetadata({
        scopeKey: null,
        hasAuthoritativeSnapshot: transportMode === "demo" && hydration === "ready",
        serverRevisions: {},
        conflicts: {},
      });
      if (transportMode !== "demo") {
        // Real daemon before its first snapshot/storeId arrives: never fire unchecked RPCs
        // without a DB scope or baseline revision.
        setCustomPersonaPersistence(null);
        return;
      }
      // Ephemeral demo sandbox: forward directly with explicit revisions when provided.
      setCustomPersonaPersistence({
        save: (persona, options) => {
          const active = tryGetClient();
          if (!active?.saveCustomPersona) return;
          const expectedRevision = typeof options?.baseRevision === "number" ? options.baseRevision : undefined;
          void active.saveCustomPersona(toWireCustomPersona(persona), expectedRevision).catch((error) => {
            reportCustomPersonaError({
              kind: "save",
              scopeKey: "demo",
              personaId: persona.id,
              persona,
              error,
            });
          });
        },
        remove: (personaId, options) => {
          const active = tryGetClient();
          if (!active?.deleteCustomPersona) return;
          const expectedRevision = typeof options?.baseRevision === "number" ? options.baseRevision : undefined;
          void active.deleteCustomPersona(personaId, expectedRevision).catch((error) => {
            reportCustomPersonaError({
              kind: "delete",
              scopeKey: "demo",
              personaId,
              error,
            });
          });
        },
      });
      return () => setCustomPersonaPersistence(null);
    }

    setCustomPersonaPersistence({
      save: (persona, options) => {
        void customController.enqueueSave(scopeKey, persona, {
          ...(options?.scopeKey !== undefined && options.scopeKey !== null
            ? { expectedScopeKey: options.scopeKey }
            : {}),
          ...(options?.baseRevision !== undefined ? { baseRevision: options.baseRevision } : {}),
          ...(options?.forceOverwrite === true ? { forceOverwrite: true } : {}),
        });
      },
      remove: (personaId, options) => {
        void customController.enqueueDelete(scopeKey, personaId, {
          ...(options?.scopeKey !== undefined && options.scopeKey !== null
            ? { expectedScopeKey: options.scopeKey }
            : {}),
          ...(options?.baseRevision !== undefined ? { baseRevision: options.baseRevision } : {}),
        });
      },
      discardConflict: (personaId) => {
        customController.discardConflict(scopeKey, personaId);
      },
    });
    return () => setCustomPersonaPersistence(null);
  }, [canStore, connectionState, customController, hydration, scopeKey, sessionGen, transportMode]);

  // Sync SQLite `custom_personas` from authoritative snapshot + one-time per-DB legacy migration.
  // Key strictly on `snapshot?.customPersonas` (not the outer `snapshot` object) so runtime-only
  // patches (`patchRuntime`, `patchSeat`, `patchPod`) never re-run persona reconciliation or consume
  // fresh local ACKs.
  const snapshotCustomPersonas = snapshot?.customPersonas;
  useEffect(() => {
    if (!Array.isArray(snapshotCustomPersonas)) return;
    if (hydration !== "ready" || confirmedEpoch === null) return;

    const { customs: serverCustoms, revisions: serverRevisions } = extractServerCustoms(snapshotCustomPersonas);
    const store = usePersonaStore.getState();

    let nextCustoms: Persona[];
    if (scopeKey === null) {
      nextCustoms = serverCustoms;
    } else {
      const client = tryGetClient();
      if (client) {
        customController.setActiveContext({
          scopeKey,
          client,
          canStore,
          isConnected: connectionState === "connected",
        });
      }
      const result = customController.applyAuthoritativeSnapshot({
        scopeKey,
        serverCustoms,
        serverRevisions,
        snapshotRef: snapshotCustomPersonas,
        canStore,
        isConnected: connectionState === "connected",
        retryToken: `${scopeKey}:${sessionGen}:${confirmedEpoch}:${connectionState}`,
      });
      nextCustoms = result.customs;
      store.syncCustomMetadata({
        scopeKey,
        hasAuthoritativeSnapshot: customController.hasAuthoritativeSnapshot(scopeKey),
        serverRevisions: result.serverRevisions,
        conflicts: customController.getConflictsForScope(scopeKey),
      });
    }

    if (JSON.stringify(nextCustoms) !== JSON.stringify(store.customs)) {
      store.adopt({ customs: nextCustoms, seats: store.seats });
    }
  }, [snapshotCustomPersonas, hydration, confirmedEpoch, canStore, connectionState, customController, scopeKey, sessionGen]);

  useEffect(() => {
    if (!snapshot) return;
    const store = usePersonaStore.getState();
    const data = { customs: store.customs, seats: store.seats };
    const adopted = adoptWorn(data, snapshot, store.pending);
    if (adopted !== data) {
      const safeCustoms = scopeKey !== null
        ? reconcileCustomPersonas(adopted.customs, customController.getPendingForScope(scopeKey))
        : adopted.customs;
      const customsChanged = JSON.stringify(safeCustoms) !== JSON.stringify(store.customs);
      const seatsChanged = adopted.seats !== data.seats;
      if (customsChanged || seatsChanged) {
        store.adopt({ customs: safeCustoms, seats: adopted.seats });
        return;
      }
    }
    if (!canStore || !settingsLoaded) return;
    const uploads = planPersonaUploads(data, snapshot, store.pending, preferredUserName, store.pendingAvatarSeats);
    const planned = new Set(uploads.map((upload) => upload.seatId));
    for (const seatId of store.pending) {
      // Chosen again before it changed anything: there is nothing to send. A held seat is planned once it settles.
      if (!planned.has(seatId) && !inFlight.current.has(seatId) && !store.pendingAvatarSeats.has(seatId)) store.settle(seatId);
    }
    for (const { seatId, expectedRevision, persona } of uploads) {
      const key = JSON.stringify([expectedRevision, persona]);
      if (inFlight.current.has(seatId) || sent.current.get(seatId) === key) continue;
      inFlight.current.add(seatId);
      sent.current.set(seatId, key);
      const running = inFlight.current;
      const chosen = store.pending.has(seatId);
      const done = (stored: boolean): void => {
        if (!running.delete(seatId) || running !== inFlight.current) return;
        const now = usePersonaStore.getState();
        const latest = useGuildStore.getState().snapshot;
        const settings = useGuildStore.getState().settings;
        // A newer choice made meanwhile is still to be sent. Without settings the name is unknown,
        // so keep the seat pending and let the effect replan once they load.
        if (stored && !settings) now.touch(seatId);
        // Held by an appearance change: leave pending as it is, so an automatic upload never turns into a choice.
        else if (stored && now.pendingAvatarSeats.has(seatId)) return;
        else if (stored && latest && settings && planPersonaUploads(now, latest, now.pending, settings.preferredUserName ?? "").some((upload) => upload.seatId === seatId)) now.touch(seatId);
        else now.settle(seatId);
        if (!stored && chosen) sent.current.delete(seatId);
      };
      useGuildStore
        .getState()
        .setSeatPersona(seatId, expectedRevision, persona, { silentInitialConflict: !chosen })
        .then(done, () => done(false));
    }
  }, [snapshot, canStore, settingsLoaded, customs, seats, pending, pendingAvatarSeats, preferredUserName, scopeKey, customController]);
}
