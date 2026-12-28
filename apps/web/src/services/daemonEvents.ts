/**
 * Maps validated live `DaemonEvent`s (Tauri `acr://event`, Companion `daemon_event` frames) onto
 * client events. Snapshot-affecting events only *request* a refresh; the sinks coalesce bursts, so
 * ten `seat_runtime_updated` frames cost one or two fetches, never ten.
 */
import type { ChatWireEntry, DaemonEvent, ProjectId } from "@acr/shared-types";

import { chatEntryForUi } from "./chatHistory";
import type { ClientEventEmitter } from "./emitter";
import { seatNoticeCode } from "./seatNotices";

export interface DaemonEventSinks {
  shouldShowChat?: (entry: ChatWireEntry) => boolean;
  /** Coalesced, epoch-fenced snapshot refresh. */
  refreshSnapshot: () => void;
  refreshWhiteboard: (projectId: ProjectId) => void;
  refreshLedgers: () => void;
  refreshSettings?: () => void;
  refreshSetupState?: () => void;
  refreshDevices?: () => void;
}

export function dispatchDaemonEvent(event: DaemonEvent, emitter: ClientEventEmitter, sinks: DaemonEventSinks): void {
  switch (event.kind) {
    case "command_catalog_updated":
    case "turn_changes_updated":
    case "seat_rewound":
    case "project_actions_updated":
    case "project_action_run_updated":
    case "causal_chain_updated":
    case "causal_chain_long":
    case "turn_policy_interrupted":
    case "harness_launch_rejected":
    case "harness_health_updated":
    case "harness_sign_in_updated":
    case "prompt_queue_updated":
    case "seat_task_list_updated":
    case "btw_updated":
    case "seat_background_tasks_updated":
    case "coins_updated":
    case "coins_invalidated":
    case "agent_outing":
    case "treat_given":
      emitter.emit(event);
      return;
    case "seat_notice": {
      const code = seatNoticeCode(event.code);
      if (!code) return;
      emitter.emit(code === event.code ? event : { ...event, code });
      if (code === "project_settings_changed") sinks.refreshSnapshot();
      return;
    }
    case "chat_upsert":
      for (const entry of event.entries) {
        if (sinks.shouldShowChat?.(entry) !== false) {
          emitter.emit({ kind: "chat_upsert", threadKey: event.threadKey, entry: chatEntryForUi(entry) });
        }
      }
      return;
    case "campus_updated":
    case "custom_personas_updated":
    case "seat_runtime_updated":
    case "approval_requested":
    case "approval_resolved":
      // The store chimes when the refreshed snapshot carries more pending requests.
      sinks.refreshSnapshot();
      return;
    case "seat_speech_bubble":
      emitter.emit({ kind: "agent_speech", seatId: event.seatId, text: event.text.trim() || null, emotion: event.emotion });
      return;
    case "seat_emote":
      emitter.emit({ kind: "agent_emote", seatId: event.seatId, emote: event.emote });
      return;
    case "seat_move_requested":
      emitter.emit({ kind: "agent_move", seatId: event.seatId, target: event.target });
      return;
    case "agent_message_sent":
      emitter.emit({ kind: "agent_message", fromSeatId: event.fromSeatId ?? "human", toSeatId: event.toSeatId, mode: event.mode, preview: event.preview,
        text: event.text, inboxId: event.inboxId, postId: event.postId, inboxState: event.inboxState, rootId: event.rootId });
      return;
    case "whiteboard_updated":
      sinks.refreshWhiteboard(event.projectId);
      return;
    case "ledger_updated":
      sinks.refreshLedgers();
      return;
    case "settings_updated":
      emitter.emit(event);
      sinks.refreshSettings?.();
      return;
    case "setup_state_updated":
      sinks.refreshSetupState?.();
      return;
    case "devices_updated":
      sinks.refreshDevices?.();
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
  }
}

/** Whether an event only counts while the daemon that sent it is the confirmed one. */
export function fencedEventEpoch(event: DaemonEvent): number | null {
  switch (event.kind) {
    case "chat_upsert":
    case "command_catalog_updated":
    case "turn_changes_updated":
    case "seat_rewound":
    case "project_actions_updated":
    case "project_action_run_updated":
    case "prompt_queue_updated":
    case "btw_updated":
    case "seat_notice":
    case "turn_policy_interrupted":
    case "harness_health_updated":
    case "harness_sign_in_updated":
    case "harness_launch_rejected":
    case "settings_updated":
    case "setup_state_updated":
    case "devices_updated":
    case "custom_personas_updated":
    case "seat_speech_bubble":
    case "seat_emote":
    case "seat_move_requested":
    case "agent_message_sent":
    case "coins_updated":
    case "coins_invalidated":
    case "agent_outing":
    case "treat_given":
      return event.daemonEpoch;
    default:
      return null;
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
