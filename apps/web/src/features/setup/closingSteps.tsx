/** Last setup steps: a real test prompt, and the summary. */
import type { ProjectPod, SeatId, SeatInstance } from "@acr/shared-types";
import { CircleCheck, CircleDashed, LoaderCircle, MessageCircle, Send } from "lucide-react";
import type { ReactElement, ReactNode } from "react";
import { useState } from "react";

import { useImeGuard } from "../../hooks";
import { useI18n } from "../../i18n";
import type { ChatEntry } from "../../services";
import { seatThreadKey } from "../../services";
import { findRuntime, healthFor, useGuildStore, useHarnessHealth, useUiStore } from "../../stores";
import { useSetupWizard } from "../../stores/setupWizardStore";
import { CharacterPortraitFrame, GuildBadge, GuildButton, GuildTextField, cx } from "../../ui";
import { LaunchRejectionNote, MANAGED_HARNESSES, isUsable } from "../harness";
import { MarkdownLite } from "../shared/MarkdownLite";
import { StepFrame, StepNote } from "./StepFrame";
import type { AgentStepProps } from "./agentSteps";
import type { TestRun } from "./setupModel";
import { podSeats, testProgress } from "./setupModel";

const NO_THREAD: readonly ChatEntry[] = Object.freeze([]);

export function TestStep({ pod }: AgentStepProps): ReactElement {
  const { t } = useI18n();
  const ime = useImeGuard();
  const snapshot = useGuildStore((state) => state.snapshot);
  const submitPrompt = useGuildStore((state) => state.submitPrompt);
  const health = useHarnessHealth((state) => state.health);
  const clearRejection = useHarnessHealth((state) => state.clearRejection);
  const seats = podSeats(snapshot, pod.id);
  const firstReady = seats.find((seat) => isUsable(healthFor(health, seat.harness))) ?? seats[0];
  const [chosen, setChosen] = useState<SeatId | null>(null);
  const [prompt, setPrompt] = useState(() => t("setup.test.prompt"));
  const [run, setRun] = useState<(TestRun & { seatId: SeatId }) | null>(null);
  const seat = seats.find(({ seatId }) => seatId === chosen) ?? firstReady ?? null;
  const thread = useGuildStore((state) => (seat ? (state.chatByThread[seatThreadKey(seat.seatId)] ?? NO_THREAD) : NO_THREAD));
  const rejected = useHarnessHealth((state) => (seat ? state.rejections[seat.seatId] !== undefined : false));
  const pending = seat ? (findRuntime(snapshot, seat.seatId)?.pendingApprovals.length ?? 0) > 0 : false;
  const progress = run !== null && seat !== null && run.seatId === seat.seatId ? testProgress(run, thread, rejected, pending) : null;
  const busy = progress !== null && (progress.phase === "sending" || progress.phase === "working" || progress.phase === "approval");

  const send = async (): Promise<void> => {
    if (seat === null || busy || prompt.trim() === "") return;
    clearRejection(seat.seatId);
    const started = { seatId: seat.seatId, sentAt: Date.now(), accepted: null, before: new Set(thread.map(({ id }) => id)) };
    setRun(started);
    const accepted = await submitPrompt({ kind: "seat", seatId: seat.seatId }, prompt);
    setRun((current) => (current !== null && current.sentAt === started.sentAt ? { ...current, accepted } : current));
  };

  if (pod.repoPath === null || seat === null) {
    return (
      <StepFrame heading={t("setup.test.heading")}>
        <StepNote>{t(seat === null ? "setup.test.noAgent" : "setup.test.noFolder")}</StepNote>
      </StepFrame>
    );
  }

  return (
    <StepFrame heading={t("setup.test.heading")} body={t("setup.test.body")}>
      <div role="radiogroup" aria-label={t("setup.test.who")} className="flex min-w-0 flex-wrap gap-2">
        {seats.map((candidate) => {
          const selected = candidate.seatId === seat.seatId;
          return (
            <button
              key={candidate.seatId}
              type="button"
              role="radio"
              aria-checked={selected}
              disabled={busy}
              onClick={() => setChosen(candidate.seatId)}
              className={cx(
                "flex min-w-0 items-center gap-2.5 rounded-2xl border-2 px-2.5 py-1.5 text-start outline-none focus-visible:ring-[3px] focus-visible:ring-sky/40 disabled:opacity-60",
                selected ? "border-sky bg-parchment-elevated shadow-md" : "border-gold/40 bg-vellum/50 hover:border-gold",
              )}
            >
              <CharacterPortraitFrame family={candidate.canonicalModelFamily} name={candidate.displayName} size={40} showCrown={false} />
              <span className="pcr-display truncate text-[14px] text-ink">{candidate.displayName}</span>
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
        <div aria-live="polite" className={cx("flex min-w-0 items-start gap-3 rounded-2xl border-s-4 bg-vellum/55 p-3", progress.phase === "answered" ? "border-mint" : progress.phase === "failed" ? "border-rose" : "border-sky")}>
          <CharacterPortraitFrame family={seat.canonicalModelFamily} name={seat.displayName} size={56} showCrown={false} />
          <div className="flex min-w-0 flex-1 flex-col gap-1.5">
            <p className="pcr-display flex items-center gap-1.5 text-[14px] leading-tight text-ink">
              {progress.phase === "answered" ? <CircleCheck size={17} aria-hidden="true" className="flex-none text-mint-deep" /> : busy ? <LoaderCircle size={17} aria-hidden="true" className="pcr-spin flex-none text-sky-deep" /> : null}
              {t(progress.phase === "answered" ? "setup.test.ok" : progress.phase === "failed" ? "setup.test.failed" : progress.phase === "approval" ? "setup.test.approval" : progress.phase === "sending" ? "setup.test.sending" : "setup.test.working")}
            </p>
            {progress.text ? <MarkdownLite text={progress.text} className="text-[14px] leading-relaxed text-ink" /> : null}
            <LaunchRejectionNote seat={seat} action={false} />
            {progress.phase === "approval" ? (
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
  const health = useHarnessHealth((state) => state.health);
  const seats = podSeats(snapshot, pod?.id ?? null);
  const usable = MANAGED_HARNESSES.filter((harness) => isUsable(healthFor(health, harness)));
  const asleep = (seat: SeatInstance): boolean => health !== null && seat.harness !== "byok" && !isUsable(healthFor(health, seat.harness));
  const complete = usable.length > 0 && pod !== null && pod.repoPath !== null && seats.length > 0 && !seats.some(asleep);
  return (
    <StepFrame heading={t(complete ? "setup.finish.heading" : "setup.finish.headingPartial")} body={t("setup.finish.again")}>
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
                  <CharacterPortraitFrame family={seat.canonicalModelFamily} name={seat.displayName} size={32} showCrown={false} framed={false} />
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
      </dl>
    </StepFrame>
  );
}
