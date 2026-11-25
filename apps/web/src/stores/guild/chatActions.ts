/** Prompts, native `/` commands, `@mention` spotlight, and the campus effect queues. */
import type { CommandInvokeResponse } from "@agc/shared-types";

import { translateCurrent } from "../../i18n";
import type { ChatTone } from "../../services";
import {
  buildMentionDirectory,
  commandResultEntry,
  humanMessage,
  newClientRequestId,
  parseMentions,
  playChime,
  randomId,
  seatThreadKey,
  threadKeyForTarget,
} from "../../services";
import { pushToast } from "../../ui";
import { findRuntime, findSeat, originSeatForTarget } from "../selectors";
import type { GuildGet, GuildSet } from "./support";
import { getClient, reportError, upsertThreadEntry } from "./support";
import type { GuildChatActions, PaperAirplaneRequest } from "./types";

const RESULT_TONE: Readonly<Record<CommandInvokeResponse["kind"], ChatTone>> = {
  dispatched: "info",
  terminal_handoff: "warning",
  guild_result: "success",
  rejected: "danger",
};

export function createChatActions(set: GuildSet, get: GuildGet): GuildChatActions {
  const upsert = (threadKey: string, entry: Parameters<typeof upsertThreadEntry>[2]): void =>
    set((state) => ({ chatByThread: upsertThreadEntry(state.chatByThread, threadKey, entry) }));

  const describeResponse = (seatName: string, response: CommandInvokeResponse): string => {
    switch (response.kind) {
      case "dispatched":
        return translateCurrent("composer.result.dispatched", { name: seatName });
      case "terminal_handoff":
        return translateCurrent("composer.result.terminal");
      case "guild_result":
        return response.message;
      case "rejected":
        return translateCurrent("composer.result.rejected", { code: response.code, reason: response.reason });
    }
  };

  return {
    submitPrompt: async (target, text) => {
      const trimmed = text.trim();
      if (!trimmed) return false;
      const { snapshot } = get();
      const threadKey = threadKeyForTarget(target);
      const origin = originSeatForTarget(snapshot, target);
      const wasBusy = findRuntime(snapshot, origin)?.activeOperation != null;
      const optimistic = humanMessage(trimmed, "sending");
      upsert(threadKey, optimistic);
      const directory = buildMentionDirectory(snapshot?.seats ?? [], snapshot?.projects ?? []);
      const planes: PaperAirplaneRequest[] = parseMentions(trimmed, directory)
        .filter((seat) => origin !== null && seat.seatId !== origin)
        .map((seat) => ({ id: randomId("plane"), fromSeatId: origin ?? seat.seatId, toSeatId: seat.seatId }));
      if (planes.length > 0) {
        set((state) => ({ pendingPaperAirplanes: [...state.pendingPaperAirplanes, ...planes] }));
        playChime("mention");
      } else {
        playChime("send");
      }
      try {
        const ack = await getClient().admitOperation({
          clientRequestId: newClientRequestId(),
          target,
          input: { kind: "literal_prompt", text: trimmed, attributedContext: [] },
          expectedTurnId: null,
        });
        upsert(threadKey, { ...optimistic, delivery: !ack.accepted ? "failed" : wasBusy ? "queued" : "delivered" });
        return ack.accepted;
      } catch (error) {
        upsert(threadKey, { ...optimistic, delivery: "failed" });
        reportError(error);
        return false;
      }
    },

    invokeSlashCommand: async (seatId, command, args, catalogRevision) => {
      const catalog = get().commandCatalogsBySeat[seatId];
      const seat = findSeat(get().snapshot, seatId);
      if (!catalog || !seat) return null;
      const threadKey = seatThreadKey(seatId);
      const label = `${command.nativeSpelling}${args.trim() ? ` ${args.trim()}` : ""}`;
      upsert(threadKey, humanMessage(label, "delivered"));
      playChime("send");
      try {
        const response = await getClient().invokeCommand({
          targetSeatId: seatId,
          // The revision the user explicitly picked from; the daemon answers STALE_CATALOG if it moved.
          catalogRevision: catalogRevision ?? catalog.catalogRevision,
          commandId: command.commandId,
          args: args.trim(),
          structuredArgs: null,
          clientRequestId: newClientRequestId(),
        });
        upsert(threadKey, commandResultEntry(label, describeResponse(seat.displayName, response), RESULT_TONE[response.kind]));
        if (response.kind === "terminal_handoff") {
          set((state) => ({ terminalLeases: { ...state.terminalLeases, [seatId]: response.lease } }));
        }
        if (response.kind === "rejected") {
          pushToast({ tone: "warning", title: label, message: response.reason });
          if (response.code === "STALE_CATALOG") void get().refreshCommandCatalog(seatId);
        }
        return response;
      } catch (error) {
        reportError(error);
        return null;
      }
    },

    completeCommand: async (seatId, commandId, argText, cursor) => {
      const { capabilities, commandCatalogsBySeat } = get();
      const catalog = commandCatalogsBySeat[seatId];
      if (!capabilities.commandCompletion || !catalog) return [];
      try {
        return await getClient().completeCommand({ seatId, catalogRevision: catalog.catalogRevision, commandId, argText, cursor });
      } catch {
        // Completion is advisory; typing must never be interrupted by a toast.
        return [];
      }
    },

    refreshCommandCatalog: async (seatId) => {
      try {
        const catalog = await getClient().listCommands(seatId);
        set((state) => ({ commandCatalogsBySeat: { ...state.commandCatalogsBySeat, [seatId]: catalog } }));
      } catch (error) {
        reportError(error);
      }
    },

    setMentionTarget: (seatId, origin = null) => {
      const current = get().mentionTarget;
      if (seatId === null) {
        if (current !== null) set({ mentionTarget: null });
        return;
      }
      if (current?.seatId === seatId && current.origin?.kind === origin?.kind) return;
      set({ mentionTarget: { seatId, origin } });
    },

    consumePaperAirplanes: () => {
      const queue = get().pendingPaperAirplanes;
      if (queue.length > 0) set({ pendingPaperAirplanes: [] });
      return queue;
    },

    consumeCelebrations: () => {
      const queue = get().pendingCelebrations;
      if (queue.length > 0) set({ pendingCelebrations: [] });
      return queue;
    },
  };
}
