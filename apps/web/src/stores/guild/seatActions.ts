/** Approvals & questions, per-seat modes, pause / sleep / interrupt, and Guild Master rewards. */
import type {
  ApprovalDecisionRequest,
  ApprovalId,
  ClientRequestId,
  RejectionCode,
  SeatId,
  SeatInstance,
} from "@agc/shared-types";

import { translateCurrent } from "../../i18n";
import type { TransportCapabilities } from "../../services";
import {
  DaemonClientError,
  newClientRequestId,
  patchRuntime,
  patchSeat,
  playChime,
  remoteApprovalModeBlock,
  removeApproval,
  restoreApproval,
  seatThreadKey,
  systemMessage,
  toDaemonClientError,
} from "../../services";
import { fireRewardBurst, pushToast } from "../../ui";
import { findPod, findRuntime, findSeat, viewMatchesApproval } from "../selectors";
import type { GuildGet, GuildSet } from "./support";
import { getClient, reportError, upsertThreadEntry } from "./support";
import type { ApprovalDecisionInput, GuildSeatActions } from "./types";

/** Failures after which the daemon state is known; anything else is ambiguous (maybe persisted). */
const DEFINITIVE_REJECTIONS: ReadonlySet<RejectionCode> = new Set<RejectionCode>([
  "ALREADY_DECIDED",
  "STALE_CONN_GEN",
  "STALE_EXPECTED_TURN",
  "POLICY_DENIED",
  "UNAVAILABLE_ON_REMOTE",
  "INVALID_INPUT",
  "INVALID_STATE_TRANSITION",
  "IDEMPOTENCY_CONFLICT",
  "UNAUTHORIZED",
  "FORBIDDEN",
  "NOT_FOUND",
  "CONFLICT",
]);

function isAllowChoice(choice: ApprovalDecisionInput["choice"]): boolean {
  return choice === "allow_once" || choice === "allow_always";
}

export function createSeatActions(set: GuildSet, get: GuildGet): GuildSeatActions {
  /** Synchronous per-approval submission lock (double clicks, Enter spam, keyboard activation). */
  const submitting = new Set<ApprovalId>();
  /** `clientRequestId`s kept for ambiguous retries, keyed by approval + chosen option. */
  const retryIds = new Map<string, ClientRequestId>();

  const capable = (key: Exclude<keyof TransportCapabilities, "runtimeDetail">, operation: string): boolean => {
    if (get().capabilities[key]) return true;
    reportError(new DaemonClientError("SERVICE_UNAVAILABLE", translateCurrent("errors.unsupported", { operation })));
    return false;
  };

  /**
   * Field-scoped optimistic seat patch: on failure only the fields this mutation owns are restored,
   * and only where they still hold the optimistic value — a newer snapshot or mutation is never undone.
   */
  const optimisticSeat = async <K extends keyof SeatInstance>(
    seatId: SeatId,
    fields: Pick<SeatInstance, K>,
    call: () => Promise<unknown>,
  ): Promise<boolean> => {
    const seat = findSeat(get().snapshot, seatId);
    if (!seat) return false;
    const keys = Object.keys(fields) as K[];
    const previous: Partial<SeatInstance> = {};
    for (const key of keys) previous[key] = seat[key];
    const before = get().snapshot;
    if (before) set({ snapshot: patchSeat(before, seatId, fields) });
    try {
      await call();
      return true;
    } catch (error) {
      const current = get().snapshot;
      const now = findSeat(current, seatId);
      if (current && now) {
        const restore: Partial<SeatInstance> = {};
        for (const key of keys) if (Object.is(now[key], fields[key])) restore[key] = previous[key];
        if (Object.keys(restore).length > 0) set({ snapshot: patchSeat(current, seatId, restore) });
      }
      reportError(error);
      return false;
    }
  };

  const dropView = (approvalId: ApprovalId): void =>
    set((state) => {
      if (!(approvalId in state.approvalPayloads)) return {};
      const approvalPayloads = { ...state.approvalPayloads };
      delete approvalPayloads[approvalId];
      return { approvalPayloads };
    });

  /** Re-read authoritative state; `false` when the daemon could not be reached. */
  const refreshAuthoritative = async (): Promise<boolean> => {
    try {
      get().setSnapshot(await getClient().getCampusSnapshot());
      return true;
    } catch {
      return false;
    }
  };

  return {
    fetchApprovalPayload: async (approvalId) => {
      try {
        const view = await getClient().getApprovalPayload(approvalId);
        set((state) => ({ approvalPayloads: { ...state.approvalPayloads, [approvalId]: view } }));
        return view;
      } catch (error) {
        reportError(error);
        return null;
      }
    },

    decideApproval: async (approval, decision) => {
      if (submitting.has(approval.approvalId)) return null;
      submitting.add(approval.approvalId);
      try {
        const { snapshot, approvalPayloads, transportMode } = get();
        const cached = approvalPayloads[approval.approvalId];
        const view = cached && viewMatchesApproval(cached, approval) ? cached : undefined;
        // Remote Allow needs the freshly fetched, action-bound view and its one-use server challenge.
        if (transportMode === "companion" && isAllowChoice(decision.choice) && !view?.remoteChallengeToken) {
          reportError(new DaemonClientError("INVALID_INPUT", translateCurrent("approvals.needsFullView")));
          return null;
        }
        const runtime = findRuntime(snapshot, approval.seatId);
        const isQuestion = approval.requestPayload?.kind === "user_input_questions" || view?.payload?.kind === "user_input_questions";
        const retryKey = `${approval.approvalId}|${decision.choice}|${decision.choiceId ?? ""}`;
        const clientRequestId = retryIds.get(retryKey) ?? newClientRequestId();
        retryIds.set(retryKey, clientRequestId);
        const request: ApprovalDecisionRequest = {
          approvalId: approval.approvalId,
          seatId: approval.seatId,
          connectionId: approval.connectionId ?? view?.connectionId ?? runtime?.fence.connectionId ?? "",
          daemonEpoch: approval.daemonEpoch,
          connGen: approval.connGen,
          choice: decision.choice,
          resolution:
            decision.resolution ??
            (isQuestion ? null : { kind: "approval", choiceId: decision.choiceId ?? null, choice: decision.choice }),
          canonicalActionDigest: approval.canonicalActionDigest,
          remoteChallengeToken: view?.remoteChallengeToken ?? null,
          clientRequestId,
        };
        const current = get().snapshot;
        if (current) set({ snapshot: removeApproval(current, approval.approvalId) });
        // The challenge token is single-use whatever happens next.
        dropView(approval.approvalId);
        try {
          const outcome = await getClient().decideApproval(request);
          retryIds.delete(retryKey);
          if (outcome === "delivered") {
            playChime(isAllowChoice(decision.choice) ? "approve" : "deny");
          } else {
            pushToast({ tone: "info", title: translateCurrent("approvals.pendingDelivery"), message: approval.title });
            await refreshAuthoritative();
          }
          return outcome;
        } catch (error) {
          const typed = toDaemonClientError(error);
          if (DEFINITIVE_REJECTIONS.has(typed.code)) retryIds.delete(retryKey);
          // The decision may already be persisted: trust the daemon, not a blind local re-insert.
          if (!(await refreshAuthoritative())) {
            const latest = get().snapshot;
            if (latest) set({ snapshot: restoreApproval(latest, approval) });
          }
          reportError(typed);
          return null;
        }
      } finally {
        submitting.delete(approval.approvalId);
      }
    },

    setSeatApprovalMode: async (seatId, mode) => {
      const { transportMode, settings } = get();
      const seat = findSeat(get().snapshot, seatId);
      if (!seat) return;
      if (transportMode === "companion" && remoteApprovalModeBlock(settings?.remoteApprovalPolicy ?? null, seat.approvalMode, mode)) {
        reportError(new DaemonClientError("POLICY_DENIED", translateCurrent("approvalMode.remoteBlocked")));
        return;
      }
      await optimisticSeat(seatId, { approvalMode: mode }, () => getClient().setSeatApprovalMode(seatId, mode));
    },

    setSeatAutonomyMode: async (seatId, mode) => {
      if (!capable("seatLifecycle", translateCurrent("autonomyMode.label"))) return;
      await optimisticSeat(seatId, { autonomyMode: mode }, () => getClient().setSeatAutonomyMode(seatId, mode));
    },

    toggleSeatPause: async (seatId) => {
      const seat = findSeat(get().snapshot, seatId);
      if (!seat || !capable("seatLifecycle", translateCurrent("inspector.pause"))) return;
      const paused = !seat.userPaused;
      const ok = await optimisticSeat(seatId, { userPaused: paused }, () =>
        getClient().setSeatPaused(seatId, { clientRequestId: newClientRequestId(), paused }),
      );
      const current = get().snapshot;
      const runtime = findRuntime(current, seatId);
      // Mirror the seat flag onto the runtime axis only when the mutation stuck.
      if (ok && current && runtime && runtime.userPaused !== paused) {
        set({ snapshot: patchRuntime(current, seatId, (value) => ({ ...value, userPaused: paused })) });
      }
    },

    setSeatAwake: async (seatId, awake) => {
      if (!capable("seatLifecycle", translateCurrent(awake ? "inspector.wake" : "inspector.sleep"))) return;
      try {
        await getClient().setSeatAwake(seatId, awake);
      } catch (error) {
        reportError(error);
      }
    },

    interruptSeat: async (seatId) => {
      if (!capable("interruptTurn", translateCurrent("inspector.interrupt"))) return;
      const expectedTurnId = findRuntime(get().snapshot, seatId)?.activeOperation?.harnessTurnId ?? null;
      const retryKey = `interrupt|${seatId}|${expectedTurnId ?? ""}`;
      if (submitting.has(retryKey)) return;
      submitting.add(retryKey);
      const clientRequestId = retryIds.get(retryKey) ?? newClientRequestId();
      retryIds.set(retryKey, clientRequestId);
      try {
        const { interrupted } = await getClient().interruptTurn({
          seatId,
          threadScope: { kind: "lead" },
          expectedTurnId,
          clientRequestId,
        });
        retryIds.delete(retryKey);
        if (!interrupted) pushToast({ tone: "info", title: translateCurrent("inspector.interrupt.nothing") });
        void refreshAuthoritative();
      } catch (error) {
        const typed = toDaemonClientError(error);
        if (DEFINITIVE_REJECTIONS.has(typed.code)) retryIds.delete(retryKey);
        reportError(typed);
      } finally {
        submitting.delete(retryKey);
      }
    },

    awardReward: async (seatId, input) => {
      const seat = findSeat(get().snapshot, seatId);
      try {
        const event = await getClient().awardReward({ seatId, ...input });
        set((state) => ({
          ledgers: state.ledgers ? { ...state.ledgers, rewardEvents: [event, ...state.ledgers.rewardEvents] } : state.ledgers,
          pendingCelebrations: [...state.pendingCelebrations, seatId],
        }));
        fireRewardBurst({ snackType: event.snackType, amount: event.amount, recipientName: seat?.displayName ?? null });
        playChime("reward");
        if (getClient().mode !== "demo") void get().refreshLedgers();
        return event;
      } catch (error) {
        reportError(error);
        return null;
      }
    },

    relocateSeat: async (request) => {
      if (!capable("seatRelocation", translateCurrent("dragGuard.operation"))) return false;
      const pod = findPod(get().snapshot, request.targetProjectId);
      const fields: Pick<SeatInstance, "projectId" | "seatObjectId"> = {
        projectId: request.targetProjectId,
        seatObjectId: request.targetObjectId,
      };
      const relocated: { seat: SeatInstance | null } = { seat: null };
      const ok =
        request.strategy === "summon_new"
          ? await getClient()
              .relocateSeat(request)
              .then((seat) => {
                relocated.seat = seat;
                return true;
              })
              .catch((error: unknown) => {
                reportError(error);
                return false;
              })
          : await optimisticSeat(request.seatId, fields, async () => {
              relocated.seat = await getClient().relocateSeat(request);
            });
      const seat = relocated.seat;
      if (!ok || seat === null) return false;
      await refreshAuthoritative();
      if (request.strategy !== "same_pod") {
        const key = request.strategy === "summon_new" ? "dragGuard.note.summoned" : "dragGuard.note.forked";
        const entry = systemMessage(translateCurrent(key, { pod: pod?.name ?? request.targetProjectId }));
        set((state) => ({ chatByThread: upsertThreadEntry(state.chatByThread, seatThreadKey(seat.seatId), entry) }));
      }
      playChime("complete");
      return true;
    },
  };
}
