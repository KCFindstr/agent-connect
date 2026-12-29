/** Last setup steps: a real test prompt, and the summary. */
import type { ProjectPod, SeatId, SeatInstance } from "@acr/shared-types";
import { CircleCheck, CircleDashed, LoaderCircle, MessageCircle, Send } from "lucide-react";
import type { ReactElement, ReactNode } from "react";
import { useEffect, useState } from "react";

import { useImeGuard } from "../../hooks";
import { useI18n } from "../../i18n";
import type { ChatEntry } from "../../services";
import { newClientRequestId, seatThreadKey } from "../../services";
import { findRuntime, healthFor, useGuildStore, useHarnessHealth, useUiStore } from "../../stores";
import type { SetupTestRun } from "../../stores/setupWizardStore";
import { useSetupWizard } from "../../stores/setupWizardStore";
import { CharacterPortraitFrame, GuildBadge, GuildButton, GuildTextField, cx, seatVisualFamily } from "../../ui";
import { LaunchRejectionNote, MANAGED_HARNESSES, isUsable } from "../harness";
import { useQueuedPrompts } from "../inspector/composer/QueuedPrompts";
import { CliRestartNotice } from "../shared/CliRestartNotice";
import { MarkdownLite } from "../shared/MarkdownLite";
import { StepFrame, StepNote } from "./StepFrame";
import type { AgentStepProps } from "./agentSteps";
import type { TestPhase } from "./setupModel";
import { podSeats, testProgress } from "./setupModel";

const NO_THREAD: readonly ChatEntry[] = Object.freeze([]);
const TEST_PHASE_LABEL = {
  sending: "setup.test.sending",
  queued: "setup.test.queued",
  working: "setup.test.working",
  approval: "setup.test.approval",
  answered: "setup.test.ok",
  failed: "setup.test.failed",
  interrupted: "setup.test.interrupted",
  unconfirmed: "setup.test.unconfirmed",
} as const satisfies Record<TestPhase, string>;

function resolveRunProgress(
  run: SetupTestRun,
  thread: readonly ChatEntry[],
  pending: boolean,
  queued: boolean,
  activeTurnId?: string | null,
) {
  const hasLivePrompt = thread.some(
    (entry) => entry.kind === "message" && entry.author === "human" && entry.clientRequestId === run.clientRequestId,
  );
  if (!hasLivePrompt && !pending && !queued && activeTurnId === undefined && run.lastPhase !== undefined) {
    return { phase: run.lastPhase, text: run.lastText ?? "" };
  }
  const accepted = run.admission === undefined ? null : run.admission?.accepted ?? false;
  return testProgress(run.clientRequestId, accepted, thread, pending, queued, activeTurnId);
}

function useTestProgress(projectId: ProjectPod["id"] | undefined, seatId?: SeatId | null) {
  const run = useSetupWizard((state) => {
    if (projectId === undefined) return null;
    if (seatId !== undefined) {
      if (seatId === null) return null;
      const seatRun = state.testRunsBySeat[seatId];
      return seatRun?.projectId === projectId ? seatRun : null;
    }
    return state.testRun?.projectId === projectId ? state.testRun : null;
  });
  const thread = useGuildStore((state) => (run ? state.chatByThread[seatThreadKey(run.seatId)] ?? NO_THREAD : NO_THREAD));
  const runtime = useGuildStore((state) => (run ? findRuntime(state.snapshot, run.seatId) : null));
  const operation = run && runtime?.activeOperation?.clientRequestId === run.clientRequestId ? runtime.activeOperation : null;
  const pending = operation !== null && (runtime?.pendingApprovals.length ?? 0) > 0;
  const queue = useQueuedPrompts(run?.seatId ?? null);
  const waiting = queue.find(({ operationId }) => operationId === run?.admission?.operationId);
  const progress = run ? resolveRunProgress(run, thread, pending, waiting !== undefined, operation?.harnessTurnId) : null;
  useEffect(() => {
    if (!run || !progress) return;
    if (
      progress.phase === "answered" ||
      progress.phase === "failed" ||
      progress.phase === "interrupted" ||
      progress.phase === "unconfirmed"
    ) {
      useSetupWizard.getState().recordTestRunOutcome(run.seatId, run.clientRequestId, progress.phase, progress.text);
    }
  }, [run, progress?.phase, progress?.text]);
  return { run, progress, needsRestart: waiting?.held === "cli_restart" };
}

export function TestStep({ pod }: AgentStepProps): ReactElement {
  const { t } = useI18n();
  const ime = useImeGuard();
  const snapshot = useGuildStore((state) => state.snapshot);
  const chatByThread = useGuildStore((state) => state.chatByThread);
  const submitPrompt = useGuildStore((state) => state.submitPrompt);
  const demo = useGuildStore((state) => state.transportMode === "demo");
  const health = useHarnessHealth((state) => state.health);
  const clearRejection = useHarnessHealth((state) => state.clearRejection);
  const testRunsBySeat = useSetupWizard((state) => state.testRunsBySeat);
  const lastRunSeatId = useSetupWizard((state) => (state.testRun?.projectId === pod.id ? state.testRun.seatId : null));
  const seats = podSeats(snapshot, pod.id);
  const firstReady = seats.find((seat) => isUsable(healthFor(health, seat.harness))) ?? seats[0];
  const [chosen, setChosen] = useState<SeatId | null>(lastRunSeatId);
  const [promptsBySeat, setPromptsBySeat] = useState<Record<SeatId, string>>({});
  const defaultPrompt = t("setup.test.prompt");
  const seat = seats.find(({ seatId }) => seatId === chosen) ?? firstReady ?? null;
  const prompt = seat ? (promptsBySeat[seat.seatId] ?? defaultPrompt) : defaultPrompt;
  const { progress, needsRestart } = useTestProgress(pod.id, seat?.seatId ?? null);
  const busy = progress !== null && (progress.phase === "sending" || progress.phase === "queued" || progress.phase === "working" || progress.phase === "approval");

  // Keep outcomes in sync for all tested seats in this project even when another CLI tab is selected.
  const perSeatPhase = seats.map((candidate) => {
    const candidateRun = testRunsBySeat[candidate.seatId];
    if (!candidateRun || candidateRun.projectId !== pod.id) return { seatId: candidate.seatId, run: null, result: null };
    const thread = chatByThread[seatThreadKey(candidate.seatId)] ?? NO_THREAD;
    const runtime = findRuntime(snapshot, candidate.seatId);
    const operation = runtime?.activeOperation?.clientRequestId === candidateRun.clientRequestId ? runtime.activeOperation : null;
    const pending = operation !== null && (runtime?.pendingApprovals.length ?? 0) > 0;
    const result = resolveRunProgress(candidateRun, thread, pending, false, operation?.harnessTurnId);
    return { seatId: candidate.seatId, run: candidateRun, result };
  });
  const phaseBySeat = new Map(perSeatPhase.map(({ seatId, result }) => [seatId, result?.phase ?? null]));

  useEffect(() => {
    for (const { seatId, run, result } of perSeatPhase) {
      if (!run || !result) continue;
      if (
        result.phase === "answered" ||
        result.phase === "failed" ||
        result.phase === "interrupted" ||
        result.phase === "unconfirmed"
      ) {
        useSetupWizard.getState().recordTestRunOutcome(seatId, run.clientRequestId, result.phase, result.text);
      }
    }
  });

  const setPrompt = (next: string): void => {
    if (!seat) return;
    setPromptsBySeat((prev) => ({ ...prev, [seat.seatId]: next }));
  };

  const send = async (): Promise<void> => {
    if (seat === null || busy || prompt.trim() === "") return;
    clearRejection(seat.seatId);
    const clientRequestId = newClientRequestId();
    const started: SetupTestRun = { projectId: pod.id, seatId: seat.seatId, clientRequestId };
    useSetupWizard.getState().recordTestRun(started);
    const admission = await submitPrompt({ kind: "seat", seatId: seat.seatId }, prompt, { clientRequestId }).catch(() => null);
    const current = useSetupWizard.getState();
    const existing = current.testRunsBySeat[seat.seatId];
    if (existing?.clientRequestId === clientRequestId) {
      useSetupWizard.getState().recordTestRun({ ...existing, admission });
    }
  };

  if (pod.repoPath === null || seat === null) {
    return (
      <StepFrame heading={t("setup.test.heading")}>
        <StepNote>{t(seat === null ? "setup.test.noAgent" : "setup.test.noFolder")}</StepNote>
      </StepFrame>
    );
  }

  return (
    <StepFrame heading={t("setup.test.heading")} body={t(demo ? "setup.test.demoBody" : "setup.test.body")}>
      <div role="radiogroup" aria-label={t("setup.test.who")} className="flex min-w-0 flex-wrap gap-2">
        {seats.map((candidate) => {
          const selected = candidate.seatId === seat.seatId;
          const seatPhase = phaseBySeat.get(candidate.seatId) ?? null;
          const seatBusy = seatPhase === "sending" || seatPhase === "queued" || seatPhase === "working" || seatPhase === "approval";
          return (
            <button
              key={candidate.seatId}
              type="button"
              role="radio"
              aria-checked={selected}
              onClick={() => setChosen(candidate.seatId)}
              className={cx(
                "flex min-w-0 cursor-pointer items-center gap-2.5 rounded-2xl border-2 px-2.5 py-1.5 text-start outline-none focus-visible:ring-[3px] focus-visible:ring-sky/40",
                selected ? "border-sky bg-parchment-elevated shadow-md" : "border-gold/40 bg-vellum/50 hover:border-gold",
              )}
            >
              <CharacterPortraitFrame family={seatVisualFamily(candidate)} name={candidate.displayName} size={40} showCrown={false} />
              <span className="pcr-display truncate text-[14px] text-ink">{candidate.displayName}</span>
              {seatPhase === "answered" ? (
                <CircleCheck size={15} aria-hidden="true" className="flex-none text-mint-deep" />
              ) : seatBusy ? (
                <LoaderCircle size={15} aria-hidden="true" className="pcr-spin flex-none text-sky-deep" />
              ) : null}
            </button>
          );
        })}
      </div>
      <form className="flex min-w-0 flex-wrap items-end gap-2" {...ime.compositionHandlers} onSubmit={ime.guardSubmit(() => void send())}>
        <GuildTextField label={t("setup.test.promptLabel")} value={prompt} maxLength={400} className="min-w-0 flex-1 basis-72" onValueChange={setPrompt} />
        <GuildButton type="submit" variant="gold" leadingIcon={<Send />} loading={busy} disabled={busy || prompt.trim() === ""}>
          {t("setup.test.send")}
        </GuildButton>
      </form>
      {progress === null ? null : (
        <div aria-live="polite" className={cx("flex min-w-0 items-start gap-3 rounded-2xl border-s-4 bg-vellum/55 p-3", progress.phase === "answered" ? "border-mint" : busy ? "border-sky" : "border-rose")}>
          <CharacterPortraitFrame family={seatVisualFamily(seat)} name={seat.displayName} size={56} showCrown={false} />
          <div className="flex min-w-0 flex-1 flex-col gap-1.5">
            <p className="pcr-display flex items-center gap-1.5 text-[14px] leading-tight text-ink">
              {progress.phase === "answered" ? <CircleCheck size={17} aria-hidden="true" className="flex-none text-mint-deep" /> : busy ? <LoaderCircle size={17} aria-hidden="true" className="pcr-spin flex-none text-sky-deep" /> : null}
              {t(TEST_PHASE_LABEL[progress.phase])}
            </p>
            {progress.text ? <MarkdownLite text={progress.text} className="text-[14px] leading-relaxed text-ink" /> : null}
            <CliRestartNotice key={seat.seatId} seatId={seat.seatId} waiting={needsRestart} />
            <LaunchRejectionNote seat={seat} action={false} />
            {progress.phase === "approval" || progress.phase === "unconfirmed" ? (
              <GuildButton
                size="xs"
                variant="sky"
                leadingIcon={<MessageCircle />}
                className="self-start"
                onClick={() => {
                  useSetupWizard.getState().close();
                  useUiStore.getState().openInspector(seat.seatId, { tab: "chat" });
                }}
              >
                {t("setup.test.openChat")}
              </GuildButton>
            ) : null}
          </div>
        </div>
      )}
    </StepFrame>
  );
}

function SummaryRow({ done, label, children }: { done: boolean; label: string; children: ReactNode }): ReactElement {
  return (
    <div className="grid min-w-0 grid-cols-[1.5rem_minmax(0,1fr)] items-start gap-x-2 gap-y-0.5 sm:grid-cols-[1.5rem_8rem_minmax(0,1fr)]">
      {done ? <CircleCheck size={20} aria-hidden="true" className="text-mint-deep" /> : <CircleDashed size={20} aria-hidden="true" className="text-ink-muted" />}
      <dt className="pcr-display text-[14px] leading-tight text-ink-soft">{label}</dt>
      <dd className="col-start-2 min-w-0 text-[14px] leading-snug text-ink sm:col-start-3">{children}</dd>
    </div>
  );
}

export function FinishStep({ pod }: { pod: ProjectPod | null }): ReactElement {
  const { t } = useI18n();
  const snapshot = useGuildStore((state) => state.snapshot);
  const chatByThread = useGuildStore((state) => state.chatByThread);
  const health = useHarnessHealth((state) => state.health);
  const testRunsBySeat = useSetupWizard((state) => state.testRunsBySeat);
  const seats = podSeats(snapshot, pod?.id ?? null);
  const usable = MANAGED_HARNESSES.filter((harness) => isUsable(healthFor(health, harness)));
  const asleep = (seat: SeatInstance): boolean => health !== null && seat.harness !== "byok" && !isUsable(healthFor(health, seat.harness));
  const { progress } = useTestProgress(pod?.id);
  const seatResults = pod
    ? seats
        .map((seat) => {
          const run = testRunsBySeat[seat.seatId];
          if (!run || run.projectId !== pod.id) return null;
          const thread = chatByThread[seatThreadKey(run.seatId)] ?? NO_THREAD;
          const runtime = findRuntime(snapshot, run.seatId);
          const operation = runtime?.activeOperation?.clientRequestId === run.clientRequestId ? runtime.activeOperation : null;
          const pending = operation !== null && (runtime?.pendingApprovals.length ?? 0) > 0;
          const result = resolveRunProgress(run, thread, pending, false, operation?.harnessTurnId);
          return { seat, run, result };
        })
        .filter((entry): entry is { seat: SeatInstance; run: SetupTestRun; result: NonNullable<typeof progress> } => entry !== null)
    : [];
  useEffect(() => {
    for (const { seat, run, result } of seatResults) {
      if (
        result.phase === "answered" ||
        result.phase === "failed" ||
        result.phase === "interrupted" ||
        result.phase === "unconfirmed"
      ) {
        useSetupWizard.getState().recordTestRunOutcome(seat.seatId, run.clientRequestId, result.phase, result.text);
      }
    }
  }, [seatResults]);
  const singleResult = seatResults[0]?.result ?? progress;
  const passed = seatResults.length > 0 ? seatResults.some(({ result }) => result.phase === "answered") : singleResult?.phase === "answered";
  const configured = usable.length > 0 && pod !== null && pod.repoPath !== null && seats.length > 0 && !seats.some(asleep);
  return (
    <StepFrame heading={t(!configured ? "setup.finish.headingPartial" : passed ? "setup.finish.heading" : "setup.finish.summary")} body={t("setup.finish.again")}>
      <dl className="flex min-w-0 flex-col gap-3 rounded-2xl bg-vellum/55 p-4">
        <SummaryRow done={usable.length > 0} label={t("setup.finish.clis")}>
          {usable.length === 0 ? "0" : usable.map((harness) => t(`settings.harness.name.${harness}`)).join(", ")}
        </SummaryRow>
        <SummaryRow done={pod !== null} label={t("setup.finish.project")}>{pod?.name ?? t("setup.project.none")}</SummaryRow>
        <SummaryRow done={pod?.repoPath != null} label={t("setup.finish.folder")}>
          {pod?.repoPath ? <span className="break-all font-mono text-[13px]">{pod.repoPath}</span> : t("setup.finish.missingFolder")}
        </SummaryRow>
        <SummaryRow done={seats.length > 0} label={t("setup.finish.agents")}>
          {seats.length === 0 ? (
            t("setup.agents.none")
          ) : (
            <span className="flex min-w-0 flex-wrap gap-2">
              {seats.map((seat) => (
                <span key={seat.seatId} className="flex min-w-0 items-center gap-1.5">
                  <CharacterPortraitFrame family={seatVisualFamily(seat)} name={seat.displayName} size={32} showCrown={false} framed={false} />
                  <span className="truncate">{seat.displayName}</span>
                  {asleep(seat) ? (
                    <GuildBadge size="sm" tone="gold">{t("setup.finish.asleep")}</GuildBadge>
                  ) : (
                    <GuildBadge size="sm" tone="neutral" variant="outline">{t(`approvalMode.${seat.approvalMode}`)}</GuildBadge>
                  )}
                </span>
              ))}
            </span>
          )}
        </SummaryRow>
        <SummaryRow done={passed} label={t("setup.finish.test")}>
          {seatResults.length > 1 ? (
            <span className="flex min-w-0 flex-wrap gap-x-3 gap-y-1">
              {seatResults.map(({ seat, result }) => (
                <span key={seat.seatId} className="inline-flex items-center gap-1.5">
                  <span className="font-bold text-ink">{seat.displayName}</span>
                  <GuildBadge size="sm" tone={result.phase === "answered" ? "mint" : result.phase === "failed" || result.phase === "interrupted" ? "rose" : "sky"}>
                    {t(result.phase === "answered" ? "setup.finish.testPassed" : TEST_PHASE_LABEL[result.phase])}
                  </GuildBadge>
                </span>
              ))}
            </span>
          ) : (
            t(passed ? "setup.finish.testPassed" : singleResult === null ? "setup.finish.testSkipped" : TEST_PHASE_LABEL[singleResult.phase])
          )}
        </SummaryRow>
      </dl>
    </StepFrame>
  );
}
