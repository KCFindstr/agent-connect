/** Approvals & questions, per-seat modes, pause / sleep / interrupt, and seat relocation. */
import type {
  ApprovalDecisionRequest,
  ApprovalId,
  ApprovalModeOutcome,
  ClientRequestId,
  ConnectionId,
  RejectionCode,
  SeatId,
  SeatInstance,
} from "@acr/shared-types";

import { translateCurrent } from "../../i18n";
import type { TransportCapabilities } from "../../services";
import {
  DaemonClientError,
  REMOTE_APPROVE_BLOCK_MESSAGE,
  childThreadKey,
  getCompanionCredGen,
  newClientRequestId,
  patchRuntime,
  patchSeat,
  remoteApprovalModeBlock,
  remoteApproveBlock,
  removeApproval,
  restoreApproval,
  seatThreadKey,
  systemMessage,
  toDaemonClientError,
} from "../../services";
import { DEFAULT_STRENGTH, assignmentFor } from "../../persona/personaModel";
import { usePersonaStore } from "../../persona/personaStore";
import { DEFAULT_PERSONA_ID } from "../../persona/presets";
import { canInterrupt, resolveStopTarget } from "../../features/inspector/seatStopTarget";
import { PERSONA_STRENGTHS, type PersonaStrength } from "../../persona/types";
import { guildText } from "../settingSpecsStore";
import { pushToast } from "../../ui";
import type { PortraitFamily } from "../../ui/lib/assets";
import { resolvePortraitFamily, seatVisualFamily } from "../../ui/lib/assets";
import { selectConfirmedRemotePolicy, selectConfirmedRequireStepUp } from "./remotePolicy";
import { clearQuestionDraft, questionDraftKey } from "../questionDraftStore";
import {
  authoritativeAllowedChoices,
  authoritativeRequestPayload,
  collectPendingApprovals,
  findPod,
  findRuntime,
  findSeat,
  isCliOpen,
  parkedCli,
  viewMatchesApproval,
} from "../selectors";
import type { GuildGet, GuildSet, ScopeOrigin } from "./support";
import { captureScopeOrigin, getClient, isScopeOriginActive, mergeThreads, reportError, upsertThreadEntry } from "./support";
import type { ApprovalDecisionInput, GuildSeatActions } from "./types";
import { playSound } from "../soundChoices";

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

  const loadForkHistory = async (seatId: SeatId): Promise<void> => {
    const origin = captureScopeOrigin(get);
    if (!get().capabilities.chatHistory) return;
    try {
      const page = await origin.client.getChatHistoryPage({ threadKey: seatThreadKey(seatId), limit: 64 });
      if (!isScopeOriginActive(get, origin)) return;
      set((state) => ({
        chatByThread: mergeThreads(page.threads, state.chatByThread),
        chatCursorByThread: { ...state.chatCursorByThread, ...page.cursors },
      }));
    } catch (error) {
      if (isScopeOriginActive(get, origin)) reportError(error);
    }
  };

  const capable = (key: Exclude<keyof TransportCapabilities, "runtimeDetail">, operation: string): boolean => {
    if (get().capabilities[key]) return true;
    reportError(new DaemonClientError("SERVICE_UNAVAILABLE", translateCurrent("errors.unsupported", { operation })));
    return false;
  };

  const closeCli = async (seatId: SeatId, connectionId: ConnectionId, idleOnly: boolean): Promise<boolean> => {
    try {
      await getClient().stopSeatBackgroundTasks(seatId, connectionId, idleOnly);
      return true;
    } catch (error) {
      reportError(error, findSeat(get().snapshot, seatId)?.displayName);
      return false;
    }
  };

  /**
   * Field-scoped optimistic seat patch bound to `(client, sessionGen, confirmedEpoch)` so a failed
   * prior-session request can never roll back or toast over a replacement session's snapshot (R12 P2 #3).
   */
  const optimisticSeat = async <K extends keyof SeatInstance>(
    seatId: SeatId,
    fields: Pick<SeatInstance, K>,
    call: (originClient: ScopeOrigin["client"]) => Promise<unknown>,
  ): Promise<boolean> => {
    const origin = captureScopeOrigin(get);
    if (origin.epoch === null) {
      reportError(new DaemonClientError("CONFLICT", "Cannot update seat until an active daemon epoch is confirmed"));
      return false;
    }
    const seat = findSeat(get().snapshot, seatId);
    if (!seat) return false;
    const keys = Object.keys(fields) as K[];
    const previous: Partial<SeatInstance> = {};
    for (const key of keys) previous[key] = seat[key];
    const before = get().snapshot;
    if (before) set({ snapshot: patchSeat(before, seatId, fields) });
    try {
      await call(origin.client);
      return isScopeOriginActive(get, origin);
    } catch (error) {
      if (isScopeOriginActive(get, origin)) {
        const current = get().snapshot;
        const now = findSeat(current, seatId);
        if (current && now) {
          const restore: Partial<SeatInstance> = {};
          for (const key of keys) if (Object.is(now[key], fields[key])) restore[key] = previous[key];
          if (Object.keys(restore).length > 0) set({ snapshot: patchSeat(current, seatId, restore) });
        }
        reportError(error);
      }
      return false;
    }
  };

  /**
   * A seat wearing its character's default persona follows a new appearance onto the new character's default.
   * A user-added or hand-picked persona stays as it is. `assign` marks the seat pending, so the choice syncs.
   * Before this browser has the seat, the daemon's record decides: a persona the user took off (`persona: null`)
   * stays off, and a stored one keeps its strength.
   */
  const switchDefaultPersona = (prevSeat: SeatInstance, prevFamily: PortraitFamily | null, nextFamily: PortraitFamily): void => {
    const { seatId } = prevSeat;
    const personas = usePersonaStore.getState();
    const snapshot = get().snapshot;
    let currentId: string | null;
    let strength: PersonaStrength | undefined;
    const record = snapshot?.seatPersonas && Object.hasOwn(snapshot.seatPersonas, seatId) ? snapshot.seatPersonas[seatId] : undefined;
    // An unsent local copy never outranks the daemon's removal.
    if (!personas.pending.has(seatId) && record && record.persona === null) return;
    if (Object.hasOwn(personas.seats, seatId)) {
      currentId = assignmentFor(personas, seatId).personaId;
    } else {
      const carried = (findSeat(snapshot, seatId) as (SeatInstance & { persona?: { personaId: string; strength: PersonaStrength } | null }) | null)?.persona;
      const worn = record?.persona ?? carried ?? null;
      currentId = worn?.personaId ?? null;
      strength = worn?.strength;
    }
    // Seats changed before the appearance picker existed may still carry the harness character's default.
    const harnessFamily = resolvePortraitFamily(prevSeat.canonicalModelFamily);
    const wearsDefault =
      currentId === null ||
      (prevFamily !== null && currentId === DEFAULT_PERSONA_ID[prevFamily]) ||
      (harnessFamily !== null && currentId === DEFAULT_PERSONA_ID[harnessFamily]);
    if (!wearsDefault) return;
    const personaId = DEFAULT_PERSONA_ID[nextFamily];
    personas.assign(seatId, strength === undefined ? { personaId } : { personaId, strength });
  };

  const dropView = (approvalId: ApprovalId): void =>
    set((state) => {
      if (!(approvalId in state.approvalPayloads)) return {};
      const approvalPayloads = { ...state.approvalPayloads };
      delete approvalPayloads[approvalId];
      return { approvalPayloads };
    });

  /** Re-read authoritative state; Companion publishes exclusively through the guarded atomic event path (P1 #2). */
  const refreshAuthoritative = async (origin: ScopeOrigin = captureScopeOrigin(get)): Promise<boolean> => {
    try {
      const fresh = await origin.client.getCampusSnapshot();
      if (!isScopeOriginActive(get, origin)) return false;
      if (origin.epoch !== null && fresh.daemonEpoch !== origin.epoch) return false;
      if (origin.client.mode !== "companion") get().setSnapshot(fresh);
      return true;
    } catch {
      return false;
    }
  };

  /** Seat and preset management: one authoritative refresh after a change, `null` when it was refused. */
  const manageSeats = async <T>(call: (client: ScopeOrigin["client"]) => Promise<T>, refresh = true): Promise<T | null> => {
    if (!capable("seatLifecycle", translateCurrent("agents.manage"))) return null;
    const origin = captureScopeOrigin(get);
    try {
      const result = await call(origin.client);
      if (!isScopeOriginActive(get, origin)) return null;
      if (refresh) await refreshAuthoritative(origin);
      return result;
    } catch (error) {
      if (isScopeOriginActive(get, origin)) reportError(error);
      return null;
    }
  };

  return {
    fetchApprovalPayload: async (approvalId) => {
      const origin = captureScopeOrigin(get);
      try {
        const view = await origin.client.getApprovalPayload(approvalId);
        // Fence against `scope_reset`, client switch, or epoch change while the GET was in flight (P1 #2).
        if (!isScopeOriginActive(get, origin)) return null;
        if (origin.epoch !== null && view.daemonEpoch !== origin.epoch) return null;
        set((state) => ({ approvalPayloads: { ...state.approvalPayloads, [approvalId]: view } }));
        return view;
      } catch (error) {
        if (isScopeOriginActive(get, origin)) reportError(error);
        return null;
      }
    },

    decideApproval: async (approval, decision) => {
      // Capture actual store `(client, sessionGen, confirmedEpoch)` and verify exact pending binding BEFORE locking, mutating, or dispatching (P1 #2).
      const state = get();
      const origin = captureScopeOrigin(get);
      const originCredGen = getCompanionCredGen();
      if (origin.epoch === null || state.snapshot === null) {
        reportError(new DaemonClientError("CONFLICT", "Cannot decide approval until an active daemon epoch is confirmed"));
        return null;
      }
      const bindingKey = questionDraftKey(approval);
      const livePending = collectPendingApprovals(state.snapshot).find(
        (item) => item.approvalId === approval.approvalId,
      );
      if (
        !livePending ||
        livePending.daemonEpoch !== origin.epoch ||
        questionDraftKey(livePending) !== bindingKey
      ) {
        reportError(new DaemonClientError("CONFLICT", "Approval request is no longer active in the current session or epoch"));
        return null;
      }
      const submitLockKey = `${origin.sessionGen}|${origin.epoch}|${bindingKey}`;
      if (submitting.has(submitLockKey)) return null;
      submitting.add(submitLockKey);
      try {
        const { snapshot, approvalPayloads } = state;
        const cached = approvalPayloads[approval.approvalId];
        const view = cached && viewMatchesApproval(cached, approval) ? cached : undefined;
        // Only choices the (authoritative) request allows ever leave the device.
        if (!authoritativeAllowedChoices(approval, view).includes(decision.choice)) {
          reportError(new DaemonClientError("INVALID_INPUT", translateCurrent("approvals.choiceNotAllowed")));
          return null;
        }
        // On a standard Companion, trust only the policy confirmed by the daemon; desktop-authority grants bypass mobile caps.
        const remote = !state.capabilities.desktopAuthority || decision.remotePolicy !== null;
        if (remote && isAllowChoice(decision.choice)) {
          const confirmedPolicy = selectConfirmedRemotePolicy(state);
          const effectivePolicy = !state.capabilities.desktopAuthority ? confirmedPolicy : (decision.remotePolicy ?? confirmedPolicy);
          const effectiveStepUp =
            !state.capabilities.desktopAuthority
              ? selectConfirmedRequireStepUp(state)
              : (decision.requireStepUpForHighRisk ?? false);
          const block = remoteApproveBlock(effectivePolicy, view?.riskClass ?? approval.riskClass, effectiveStepUp);
          if (block) {
            const code = block === "step_up_required" ? "FORBIDDEN" : "POLICY_DENIED";
            reportError(new DaemonClientError(code, translateCurrent(REMOTE_APPROVE_BLOCK_MESSAGE[block])));
            return null;
          }
          // Remote Allow needs the fetched, action-bound view.
          if (!view) {
            reportError(new DaemonClientError("INVALID_INPUT", translateCurrent("approvals.needsFullView")));
            return null;
          }
        }
        const runtime = findRuntime(snapshot, approval.seatId);
        const isQuestion = authoritativeRequestPayload(approval, view)?.kind === "user_input_questions";
        const retryKey = `${submitLockKey}|${decision.choice}|${decision.choiceId ?? ""}`;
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
          clientRequestId,
          ...(decision.note && decision.choice === "reject_once" ? { note: decision.note } : {}),
        };
        if (!isScopeOriginActive(get, origin)) return null;
        const current = get().snapshot;
        if (current) set({ snapshot: removeApproval(current, approval.approvalId) });
        try {
          const outcome = await origin.client.decideApproval(request, remote);
          if (isScopeOriginActive(get, origin)) dropView(approval.approvalId);
          retryIds.delete(retryKey);
          // Clear the submitted binding's draft on confirmed daemon acceptance BEFORE the transport-scope guard
          // (guarded by credential generation so a replacement session's drafts can never be touched, R10 P2 #2).
          if (origin.client.mode !== "companion" || getCompanionCredGen() === originCredGen) {
            clearQuestionDraft(approval);
          }
          if (!isScopeOriginActive(get, origin)) return null;
          if (outcome === "delivered") {
            playSound(isAllowChoice(decision.choice) ? "approve" : "deny");
          } else {
            pushToast({ tone: "info", title: translateCurrent("approvals.pendingDelivery"), message: approval.title });
            await refreshAuthoritative(origin);
            if (!isScopeOriginActive(get, origin)) return null;
          }
          return outcome;
        } catch (error) {
          const typed = toDaemonClientError(error);
          if (DEFINITIVE_REJECTIONS.has(typed.code)) retryIds.delete(retryKey);
          // Fence rollback & refresh against `scope_reset` / epoch change so stale approvals never reappear (P1 #2).
          if (!isScopeOriginActive(get, origin)) return null;
          if (!(await refreshAuthoritative(origin))) {
            if (isScopeOriginActive(get, origin)) {
              const latest = get().snapshot;
              if (latest) set({ snapshot: restoreApproval(latest, approval) });
            }
          }
          if (isScopeOriginActive(get, origin)) reportError(typed);
          return null;
        }
      } finally {
        submitting.delete(submitLockKey);
      }
    },

    setSeatApprovalMode: async (seatId, mode) => {
      const state = get();
      const seat = findSeat(state.snapshot, seatId);
      if (!seat) return;
      if (!state.capabilities.desktopAuthority && remoteApprovalModeBlock(seat.approvalMode, mode)) {
        reportError(new DaemonClientError("POLICY_DENIED", translateCurrent("approvalMode.blocked.remote")));
        return;
      }
      const result: { outcome?: ApprovalModeOutcome } = {};
      const applied = await optimisticSeat(seatId, { approvalMode: mode }, async (client) => {
        result.outcome = await client.setSeatApprovalMode(seatId, mode);
      });
      // A stopped turn is announced by `turn_policy_interrupted`; only the deferred case needs a word here.
      if (applied && result.outcome?.appliesFrom === "next_turn") {
        pushToast({ tone: "info", title: translateCurrent("approvalMode.nextTurn", { name: seat.displayName }) });
      }
    },

    setSeatAutonomyMode: async (seatId, mode) => {
      if (!capable("seatLifecycle", translateCurrent("autonomyMode.label"))) return;
      await optimisticSeat(seatId, { autonomyMode: mode }, (client) => client.setSeatAutonomyMode(seatId, mode));
    },

    setSeatAwake: async (seatId, awake) => {
      if (!capable("seatLifecycle", translateCurrent(awake ? "inspector.wake" : "inspector.sleep"))) return;
      await optimisticSeat(seatId, { userAsleep: !awake }, (client) => client.setSeatAwake(seatId, awake));
    },

    // Work the person was not told about, because it began since, makes the daemon refuse.
    releaseCli: async (seatId, { connectionId, busy }) => {
      if (capable("seatLifecycle", translateCurrent("cli.release"))) await closeCli(seatId, connectionId, !busy);
    },

    releaseIdleClis: async (seatIds) => {
      const open = seatIds.map((seatId) => findRuntime(get().snapshot, seatId)).filter(isCliOpen);
      const idle = open.map((runtime) => ({ seatId: runtime.seatId, cli: parkedCli(runtime) })).filter(({ cli }) => cli?.busy === false);
      if (idle.length < open.length) {
        reportError(new DaemonClientError("CONFLICT", translateCurrent("errors.code.CONFLICT")));
        return false;
      }
      for (const { seatId, cli } of idle) {
        if (cli && !(await closeCli(seatId, cli.connectionId, true))) return false;
      }
      return true;
    },

    interruptSeat: async (seatId, conversation) => {
      if (!capable("interruptTurn", translateCurrent("inspector.interrupt"))) return;
      const runtime = findRuntime(get().snapshot, seatId);
      if (!canInterrupt(runtime, true, get().capabilities.runtimeDetail, conversation)) return;
      const { threadScope, expectedOperationId, expectedTurnId } = resolveStopTarget(runtime, conversation) ?? {
        threadScope: { kind: "lead" as const },
        expectedOperationId: null,
        expectedTurnId: null,
      };
      const childKey = threadScope.kind === "child" ? childThreadKey(seatId, threadScope.childId) : null;
      const retryKey = `interrupt|${childKey ?? seatId}|${expectedOperationId ?? ""}|${expectedTurnId ?? ""}`;
      if (submitting.has(retryKey)) return;
      submitting.add(retryKey);
      const clientRequestId = retryIds.get(retryKey) ?? newClientRequestId();
      retryIds.set(retryKey, clientRequestId);
      try {
        await getClient().interruptTurn({
          seatId,
          threadScope,
          expectedOperationId,
          expectedTurnId,
          clientRequestId,
        });
        retryIds.delete(retryKey);
        set((state) => {
          const entries = Object.entries(state.pendingSubmitByThread).filter(
            ([threadKey, rec]) => rec.seatId !== seatId || (childKey !== null && threadKey !== childKey),
          );
          return entries.length === Object.keys(state.pendingSubmitByThread).length
            ? state
            : { pendingSubmitByThread: Object.fromEntries(entries) };
        });
        void refreshAuthoritative();
      } catch (error) {
        const typed = toDaemonClientError(error);
        if (DEFINITIVE_REJECTIONS.has(typed.code)) retryIds.delete(retryKey);
        reportError(typed);
      } finally {
        submitting.delete(retryKey);
      }
    },

    setQuotaResume: async (seatId, operationId, enabled) => {
      const origin = captureScopeOrigin(get);
      const show = (value: boolean): void =>
        set((state) => {
          const shown = findRuntime(state.snapshot, seatId)?.quotaResume;
          if (!state.snapshot || shown?.operationId !== operationId) return state;
          return { snapshot: patchRuntime(state.snapshot, seatId, (runtime) => ({ ...runtime, quotaResume: { ...shown, enabled: value } })) };
        });
      show(enabled);
      try {
        await origin.client.setQuotaResume(seatId, operationId, enabled);
        await refreshAuthoritative(origin);
      } catch (error) {
        if (!isScopeOriginActive(get, origin)) return;
        show(!enabled);
        reportError(error);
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
          : await optimisticSeat(request.seatId, fields, async (client) => {
              relocated.seat = await client.relocateSeat(request);
            });
      const seat = relocated.seat;
      if (!ok || seat === null) return false;
      await refreshAuthoritative();
      if (request.strategy === "summary_fork") await loadForkHistory(seat.seatId);
      if (request.strategy === "summon_new") {
        const key = "dragGuard.note.summoned";
        const entry = systemMessage(translateCurrent(key, { pod: pod?.name ?? request.targetProjectId }));
        set((state) => ({ chatByThread: upsertThreadEntry(state.chatByThread, seatThreadKey(seat.seatId), entry) }));
      }
      playSound("complete");
      return true;
    },

    createSeat: async (draft, clientRequestId) => {
      const seat = await manageSeats((client) => client.createSeat(draft, clientRequestId));
      if (seat) {
        const wanted = guildText(get().settings, "persona.intensity", DEFAULT_STRENGTH);
        const strength = PERSONA_STRENGTHS.find((value) => value === wanted);
        if (strength && strength !== DEFAULT_STRENGTH) usePersonaStore.getState().assign(seat.seatId, { strength });
        void get().refreshCommandCatalog(seat.seatId, { silent: true });
        playSound("complete");
      }
      return seat;
    },
    forkSeat: async (sourceSeatId, displayName, seatObjectId = null) => {
      const clientRequestId = newClientRequestId();
      const seat = await manageSeats((client) =>
        client.forkSeat({
          clientRequestId,
          sourceSeatId,
          displayName: displayName?.trim() || null,
          seatObjectId,
        }),
      );
      if (seat) {
        await loadForkHistory(seat.seatId);
        void get().refreshCommandCatalog(seat.seatId, { silent: true });
        playSound("complete");
      }
      return seat;
    },
    updateSeat: (seatId, patch) => manageSeats((client) => client.updateSeat(seatId, patch)),
    setSeatAvatarFamily: async (seatId, family) => {
      // One appearance change per seat at a time, so a second call can never release the first one's hold.
      if (usePersonaStore.getState().pendingAvatarSeats.has(seatId)) return false;
      if (!capable("seatLifecycle", translateCurrent("agents.manage"))) return false;
      const prevSeat = findSeat(get().snapshot, seatId);
      const prevFamily = prevSeat ? resolvePortraitFamily(seatVisualFamily(prevSeat)) : null;
      const nextFamily = prevSeat ? resolvePortraitFamily(seatVisualFamily({ ...prevSeat, avatarFamily: family })) : null;
      // Hold this seat's persona uploads until the daemon confirms or refuses the new look.
      usePersonaStore.getState().holdAvatar(seatId, true);
      try {
        const ok = await optimisticSeat(seatId, { avatarFamily: family }, (client) => client.updateSeat(seatId, { avatarFamily: family }));
        if (ok && prevSeat && nextFamily && prevFamily !== nextFamily) switchDefaultPersona(prevSeat, prevFamily, nextFamily);
        return ok;
      } finally {
        usePersonaStore.getState().holdAvatar(seatId, false);
      }
    },
    setSeatAutoWake: async (seatId, autoWake) => {
      if (!capable("seatLifecycle", translateCurrent("autoWake.title"))) return false;
      return optimisticSeat(seatId, { autoWake }, (client) => client.updateSeat(seatId, { autoWake }));
    },
    retireSeat: async (seatId) => (await manageSeats((client) => client.retireSeat(seatId))) !== null,
    listRetiredSeats: async (projectId) =>
      get().capabilities.seatRestore ? manageSeats((client) => client.listRetiredSeats(projectId), false) : null,
    restoreSeat: async (request) => {
      if (!get().capabilities.seatRestore) return null;
      const seat = await manageSeats((client) => client.restoreSeat(request));
      if (seat) {
        void get().refreshCommandCatalog(seat.seatId, { silent: true });
        playSound("complete");
      }
      return seat;
    },
    setSeatPersona: async (seatId, expectedRevision, persona, options) => {
      if (!get().capabilities.seatPersona) return false;
      const origin = captureScopeOrigin(get);
      try {
        const record = await origin.client.setSeatPersona(seatId, expectedRevision, persona);
        const current = get().snapshot;
        if (!isScopeOriginActive(get, origin) || !current) return false;
        if ((current.seatPersonas?.[seatId]?.revision ?? 0) < record.revision) {
          set({ snapshot: { ...current, seatPersonas: { ...current.seatPersonas, [seatId]: record } } });
        }
        return true;
      } catch (error) {
        if (isScopeOriginActive(get, origin)) {
          if (!(options?.silentInitialConflict && expectedRevision === 0 && toDaemonClientError(error).code === "REVISION_CONFLICT")) reportError(error);
          await refreshAuthoritative(origin);
        }
        return false;
      }
    },
    pickHostPath: async (mode) => {
      if (!get().capabilities.folderPicker) return null;
      const origin = captureScopeOrigin(get);
      try {
        const path = await origin.client.pickHostPath(mode);
        return isScopeOriginActive(get, origin) ? path : null;
      } catch (error) {
        if (isScopeOriginActive(get, origin)) reportError(error);
        return null;
      }
    },
    listSeatPresets: () => manageSeats((client) => client.listSeatPresets(), false),
    createSeatPreset: (draft) => manageSeats((client) => client.createSeatPreset(draft), false),
    updateSeatPreset: (presetId, draft) => manageSeats((client) => client.updateSeatPreset(presetId, draft), false),
    deleteSeatPreset: async (presetId) =>
      (await manageSeats((client) => client.deleteSeatPreset(presetId).then(() => true), false)) !== null,
  };
}
