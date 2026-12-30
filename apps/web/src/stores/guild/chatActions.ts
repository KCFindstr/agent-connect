/** Prompts, native `/` commands, `@mention` spotlight, and the campus effect queues. */
import type { CommandInvokeResponse } from "@acr/shared-types";

import { rejectionMessage } from "../../services/errors";
import { chatEntryKey } from "../../services/chatHistory";
import { messageRefs, sentCommentBlock } from "../../services/messageRefs";
import { translateCurrent } from "../../i18n";
import type { ChatTone } from "../../services";
import {
  DaemonClientError,
  buildMentionDirectory,
  commandResultEntry,
  getCompanionCredGen,
  humanMessage,
  newClientRequestId,
  parseMentions,
  randomId,
  seatThreadKey,
  threadKeyForTarget,
} from "../../services";
import { pushToast } from "../../ui";
import { preparePromptSubmission } from "../../features/inspector/composer/composerModel";
import { isWorkEntry } from "../../features/shared/workSummary";
import { findSeat, originSeatForTarget } from "../selectors";
import type { GuildGet, GuildSet } from "./support";
import { captureScopeOrigin, getClient, isScopeOriginActive, reportError, upsertThreadEntry } from "./support";
import type { GuildChatActions, PaperAirplaneRequest } from "./types";
import { playSound } from "../soundChoices";

/** How many pages one "Load older" click may read while it looks for the previous message (about 4,000 entries). */
const OLDER_HISTORY_MAX_PAGES = 40;

const RESULT_TONE: Readonly<Record<CommandInvokeResponse["kind"], ChatTone>> = {
  dispatched: "info",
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
      case "guild_result":
        return response.message;
      case "rejected":
        return translateCurrent("composer.result.rejected", { code: response.code, reason: rejectionMessage({ code: response.code, message: response.reason }, seatName) });
    }
  };

  return {
    submitPrompt: async (target, text, extras = {}, attachments = []) => {
      const trimmed = text.trim();
      if (!trimmed && (extras.attachmentIds?.length ?? 0) === 0) return null;
      const { snapshot } = get();
      const origin = captureScopeOrigin(get);
      const originCredGen = getCompanionCredGen();
      if (origin.epoch === null || snapshot === null) {
        reportError(new DaemonClientError("CONFLICT", "Cannot send prompt until an active daemon epoch is confirmed"));
        return null;
      }
      const threadKey = threadKeyForTarget(target);
      const originSeat = originSeatForTarget(snapshot, target);
      const agent = findSeat(snapshot, originSeat)?.displayName;
      const clientRequestId = extras.clientRequestId ?? newClientRequestId();
      const { request, contextFits } = preparePromptSubmission({
        clientRequestId,
        target,
        text: trimmed,
        attachmentIds: extras.attachmentIds,
        fileMentions: extras.mentions?.map(({ path }) => path),
        artifactMentions: extras.artifactMentions,
        btwMentions: extras.btwMentions,
        lineComments: extras.lineComments,
        imageAnnotations: extras.imageAnnotations,
        extraAttributedContext: extras.sentComments?.map(sentCommentBlock),
      });
      if (!contextFits) {
        pushToast({ tone: "warning", title: translateCurrent("review.composer.limit") });
        return null;
      }
      if (extras.command) {
        if (target.kind !== "seat" || request.input.kind !== "literal_prompt") return null;
        const blocks = request.input.attributedContext ?? [];
        request.input = {
          kind: "registry_command",
          request: {
            ...extras.command,
            targetSeatId: target.seatId,
            clientRequestId,
            structuredArgs: blocks.length ? { kind: "context", blocks } : null,
          },
        };
      }
      const optimistic = {
        ...humanMessage(trimmed, "sending"),
        clientRequestId,
        ...(attachments.length > 0 ? { attachments } : {}),
        ...messageRefs(request, extras.artifactMentions, extras.btwMentions),
      };
      upsert(threadKey, optimistic);
      const targetProjectId =
        target.kind === "project_talk"
          ? target.projectId
          : (snapshot.seats.find((seat) => seat.seatId === originSeat)?.projectId ?? null);
      const directory = buildMentionDirectory(snapshot.seats, snapshot.projects);
      const planes: PaperAirplaneRequest[] = parseMentions(trimmed, directory, targetProjectId)
        .filter((seat) => originSeat !== null && seat.seatId !== originSeat)
        .map((seat) => ({ id: randomId("plane"), fromSeatId: originSeat ?? seat.seatId, toSeatId: seat.seatId }));
      if (planes.length > 0) {
        set((state) => ({ pendingPaperAirplanes: [...state.pendingPaperAirplanes, ...planes] }));
        playSound("mention");
      } else {
        playSound("send");
      }
      const canReconcileSurvivingEntry = (): boolean => {
        if (getClient() !== origin.client || get().connectionState === "unauthorized") return false;
        if (origin.client.mode === "companion" && getCompanionCredGen() !== originCredGen) return false;
        return (get().chatByThread[threadKey] ?? []).some((entry) => entry.id === optimistic.id);
      };
      try {
        // The composer's draft context (artifact chips, line comments, image regions) becomes mentions + attributed context.
        const ack = await origin.client.admitOperation(request);
        // Reconcile within the exact scope OR for a surviving entry across a same-credential reset (R10 P2 #4).
        if (!isScopeOriginActive(get, origin) && !canReconcileSurvivingEntry()) return null;
        upsert(threadKey, {
          ...optimistic,
          ...(ack.operationId ? { operationId: ack.operationId } : {}),
          delivery: !ack.accepted ? "failed" : ack.delivery === "queued" ? "queued" : "delivered",
        });
        set((state) => {
          const next = { ...state.pendingSubmitByThread };
          if (ack.accepted && ack.delivery === "started") {
            const thread = state.chatByThread[threadKey] ?? [];
            const optimisticIdx = thread.findIndex((entry) => entry.id === optimistic.id);
            const hasResponseAfter =
              optimisticIdx >= 0 &&
              thread
                .slice(optimisticIdx + 1)
                .some((entry) => entry.kind !== "status" && !(entry.kind === "message" && entry.author === "human"));
            if (!hasResponseAfter) {
              next[threadKey] = { startedAt: optimistic.createdAt, seatId: originSeat, sawActiveOp: false };
            } else {
              delete next[threadKey];
            }
          } else {
            delete next[threadKey];
          }
          return { pendingSubmitByThread: next };
        });
        return ack;
      } catch (error) {
        if (isScopeOriginActive(get, origin)) {
          upsert(threadKey, { ...optimistic, delivery: "failed" });
          set((state) => {
            if (!(threadKey in state.pendingSubmitByThread)) return state;
            const next = { ...state.pendingSubmitByThread };
            delete next[threadKey];
            return { pendingSubmitByThread: next };
          });
          reportError(error, agent);
          return null;
        }
        if (canReconcileSurvivingEntry()) {
          upsert(threadKey, { ...optimistic, delivery: "unknown" });
        }
        return null;
      }
    },

    invokeSlashCommand: async (seatId, command, args, catalogRevision) => {
      const catalog = get().commandCatalogsBySeat[seatId];
      const seat = findSeat(get().snapshot, seatId);
      if (!catalog || !seat) return null;
      // Capture full scope origin BEFORE dispatching so a stale response never refreshes or mutates a replacement scope (P1 #2).
      const origin = captureScopeOrigin(get);
      const threadKey = seatThreadKey(seatId);
      const label = `${command.nativeSpelling}${args.trim() ? ` ${args.trim()}` : ""}`;
      upsert(threadKey, { ...humanMessage(label, "delivered"), isCommand: true });
      playSound("send");
      try {
        const response = await origin.client.invokeCommand({
          targetSeatId: seatId,
          // The revision the user explicitly picked from; the daemon answers STALE_CATALOG if it moved.
          catalogRevision: catalogRevision ?? catalog.catalogRevision,
          commandId: command.commandId,
          args: args.trim(),
          structuredArgs: null,
          clientRequestId: newClientRequestId(),
        });
        if (!isScopeOriginActive(get, origin)) return null;
        // A command that went to the CLI already shows as its own bubble, which is all chat history
        // keeps for it, so only results and refusals get a card here.
        if (response.kind !== "dispatched") {
          upsert(threadKey, commandResultEntry(label, describeResponse(seat.displayName, response), RESULT_TONE[response.kind]));
        }
        if (response.kind === "rejected") {
          pushToast({ tone: "warning", title: label, message: rejectionMessage({ code: response.code, message: response.reason }, seat.displayName) });
          if (response.code === "STALE_CATALOG") void get().refreshCommandCatalog(seatId);
        }
        return response;
      } catch (error) {
        if (isScopeOriginActive(get, origin)) reportError(error);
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

    refreshCommandCatalog: async (seatId, options) => {
      const origin = captureScopeOrigin(get);
      try {
        const catalog = await origin.client.listCommands(seatId);
        if (!isScopeOriginActive(get, origin)) return;
        set((state) => {
          const existing = state.commandCatalogsBySeat[seatId];
          if (existing && existing.catalogRevision > catalog.catalogRevision) return state;
          return { commandCatalogsBySeat: { ...state.commandCatalogsBySeat, [seatId]: catalog } };
        });
      } catch (error) {
        if (!options?.silent && isScopeOriginActive(get, origin)) reportError(error);
      }
    },

    loadOlderChatHistory: async (threadKey) => {
      const current = get();
      const cursor = current.chatCursorByThread[threadKey];
      if (cursor === undefined || cursor === null || current.loadingOlderByThread[threadKey]) return;
      const origin = captureScopeOrigin(get);
      set((state) => ({
        loadingOlderByThread: { ...state.loadingOlderByThread, [threadKey]: true },
      }));
      const stopLoading = (): void =>
        set((state) => ({ loadingOlderByThread: { ...state.loadingOlderByThread, [threadKey]: false } }));
      try {
        // A long turn can hold thousands of tool calls and thinking blocks, which all collapse into one
        // work card. Keep paging back in the same click until a message turns up, adding each page as it
        // comes so the card visibly grows, with a bound so one click can't run away.
        let expected: number | null = cursor;
        for (let i = 0; i < OLDER_HISTORY_MAX_PAGES && expected !== null; i += 1) {
          const beforeSeq: number = expected;
          const page = await origin.client.getChatHistoryPage({ threadKey, beforeSeq, limit: i === 0 ? 32 : 100 });
          if (!isScopeOriginActive(get, origin)) return;
          if (get().chatCursorByThread[threadKey] !== beforeSeq) {
            stopLoading();
            return;
          }
          const nextCursor: number | null = page.cursors[threadKey] ?? null;
          if (nextCursor !== null && nextCursor >= beforeSeq) throw new Error("Chat history cursor did not advance");
          const entries = page.threads[threadKey] ?? [];
          set((state) => {
            const existing = state.chatByThread[threadKey] ?? [];
            const seen = new Set(existing.map(chatEntryKey));
            const uniqueOlder = entries.filter((entry) => {
              const k = chatEntryKey(entry);
              if (seen.has(k)) return false;
              seen.add(k);
              return true;
            });
            return {
              chatByThread:
                uniqueOlder.length > 0
                  ? { ...state.chatByThread, [threadKey]: [...uniqueOlder, ...existing] }
                  : state.chatByThread,
              chatCursorByThread: { ...state.chatCursorByThread, [threadKey]: nextCursor },
            };
          });
          expected = nextCursor;
          if (entries.some((entry) => entry.kind !== "status" && !isWorkEntry(entry))) break;
        }
        stopLoading();
      } catch (error) {
        if (!isScopeOriginActive(get, origin)) return;
        stopLoading();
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
  };
}
