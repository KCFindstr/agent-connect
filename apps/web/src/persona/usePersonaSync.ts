/** Keeps the persona library and the daemon's stored personas in step while a campus is open. */
import type { SeatId } from "@acr/shared-types";
import { useEffect, useRef } from "react";

import { useGuildStore } from "../stores";
import { adoptWorn, planPersonaUploads } from "./personaSync";
import { usePersonaStore } from "./personaStore";

export function usePersonaSync(): void {
  const snapshot = useGuildStore((state) => state.snapshot);
  const canStore = useGuildStore((state) => state.capabilities.seatPersona);
  const sessionGen = useGuildStore((state) => state.sessionGen);
  /** Settings load after the snapshot and reset on every reconnect: until they do, the user's
   *  name is unknown and planning would upload default-titled personas over the stored ones. */
  const settingsLoaded = useGuildStore((state) => state.settings !== null);
  const preferredUserName = useGuildStore((state) => state.settings?.preferredUserName ?? "");
  const customs = usePersonaStore((state) => state.customs);
  const seats = usePersonaStore((state) => state.seats);
  const pending = usePersonaStore((state) => state.pending);
  const inFlight = useRef<Set<SeatId>>(new Set());
  /** The last text sent for each seat, so a refused one is not sent again until it changes. */
  const sent = useRef<Map<SeatId, string>>(new Map());

  useEffect(() => {
    inFlight.current = new Set();
    sent.current = new Map();
    usePersonaStore.getState().settle(null);
  }, [sessionGen]);

  useEffect(() => {
    if (!snapshot) return;
    const store = usePersonaStore.getState();
    const data = { customs: store.customs, seats: store.seats };
    const adopted = adoptWorn(data, snapshot, store.pending);
    if (adopted !== data) {
      store.adopt(adopted);
      return;
    }
    if (!canStore || !settingsLoaded) return;
    const uploads = planPersonaUploads(data, snapshot, store.pending, preferredUserName);
    const planned = new Set(uploads.map((upload) => upload.seatId));
    for (const seatId of store.pending) {
      // Chosen again before it changed anything: there is nothing to send.
      if (!planned.has(seatId) && !inFlight.current.has(seatId)) store.settle(seatId);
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
        else if (stored && latest && settings && planPersonaUploads(now, latest, now.pending, settings.preferredUserName ?? "").some((upload) => upload.seatId === seatId)) now.touch(seatId);
        else now.settle(seatId);
        if (!stored && chosen) sent.current.delete(seatId);
      };
      useGuildStore
        .getState()
        .setSeatPersona(seatId, expectedRevision, persona)
        .then(done, () => done(false));
    }
  }, [snapshot, canStore, settingsLoaded, customs, seats, pending, preferredUserName]);
}
