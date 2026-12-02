/**
 * Maps validated live `DaemonEvent`s (Tauri `acr://event`, Companion `daemon_event` frames) onto
 * client events. Snapshot-affecting events only *request* a refresh; the sinks coalesce bursts, so
 * ten `seat_runtime_updated` frames cost one or two fetches, never ten.
 */
import type { DaemonEvent, ProjectId } from "@acr/shared-types";

import type { ClientEventEmitter } from "./emitter";
import { cloneValidDaemonEvent } from "./wireGuards";

export interface DaemonEventSinks {
  /** Coalesced, epoch-fenced snapshot refresh. */
  refreshSnapshot: () => void;
  refreshWhiteboard: (projectId: ProjectId) => void;
  refreshLedgers: () => void;
}

export function dispatchDaemonEvent(rawEvent: DaemonEvent, emitter: ClientEventEmitter, sinks: DaemonEventSinks): void {
  const event = cloneValidDaemonEvent(rawEvent);
  if (!event) return;
  switch (event.kind) {
    case "campus_updated":
    case "seat_runtime_updated":
    case "approval_requested":
    case "approval_resolved":
      // The store chimes when the refreshed snapshot carries more pending requests.
      sinks.refreshSnapshot();
      return;
    case "seat_speech_bubble":
      emitter.emit({ kind: "activity", seatId: event.seatId, hint: event.text ? { text: event.text, toolLabel: null } : null });
      return;
    case "whiteboard_updated":
      sinks.refreshWhiteboard(event.projectId);
      return;
    case "ledger_updated":
      sinks.refreshLedgers();
      return;
    case "activity_logged": {
      const daemonEpoch = event.daemonEpoch;
      emitter.emit(
        daemonEpoch !== undefined
          ? { kind: "activity_logged", entry: event.entry, daemonEpoch }
          : { kind: "activity_logged", entry: event.entry },
      );
      return;
    }
    case "daemon_draining":
      emitter.emit({ kind: "connection", state: "reconnecting" });
      return;
    case "seat_emote":
    case "seat_move_requested":
      // Ambient choreography is owned by the campus engine; nothing to project here yet.
      return;
  }
}

/** Collapse repeated per-project / ledger refresh requests that land in the same task. */
export function createKeyedCoalescer(run: (key: string) => void): (key: string) => void {
  const pending = new Set<string>();
  return (key) => {
    if (pending.has(key)) return;
    pending.add(key);
    queueMicrotask(() => {
      pending.delete(key);
      run(key);
    });
  };
}
