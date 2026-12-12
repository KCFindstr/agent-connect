/** First-run setup: CLIs, project, agents, personas, safety and a test prompt, one step at a time. Reopens from Settings. */
import type { ProjectId } from "@acr/shared-types";
import { AlertTriangle, ArrowLeft, ArrowRight, Check, DoorOpen, Hammer } from "lucide-react";
import type { ReactElement } from "react";
import { useCallback, useEffect, useId, useRef, useState } from "react";

import { useI18n } from "../../i18n";
import { useGuildStore, useUiStore } from "../../stores";
import type { SetupStep } from "../../stores/setupWizardStore";
import { SETUP_STEPS, useSetupWizard } from "../../stores/setupWizardStore";
import { GuildButton, GuildModal, cx, toneClass } from "../../ui";
import { beginProjectCarpetPlacement } from "../build-mode";
import { ProjectStep } from "./ProjectStep";
import { StepNote } from "./StepFrame";
import { AgentsStep, PersonasStep, SafetyStep } from "./agentSteps";
import { FinishStep, TestStep } from "./closingSteps";
import { ClisStep, WelcomeStep } from "./introSteps";
import { activePods, neighbourStep, stepIndex } from "./setupModel";

function StepRail({ step, onStep }: { step: SetupStep; onStep: (step: SetupStep) => void }): ReactElement {
  const { t } = useI18n();
  const current = stepIndex(step);
  const furthest = useSetupWizard((state) => state.furthestStepIndex);
  return (
    <nav aria-label={t("setup.title")} className="min-w-0">
      <p className="pcr-display mb-2 text-[13px] text-ink-soft md:hidden">{t("setup.progress", { current: current + 1, total: SETUP_STEPS.length })}</p>
      <ol className="flex min-w-0 gap-1 md:flex-col">
        {SETUP_STEPS.map((candidate, index) => {
          const active = candidate === step;
          const done = !active && (index < current || index < furthest);
          return (
            <li key={candidate} className="min-w-0 flex-1 md:flex-none">
              <button
                type="button"
                aria-current={active ? "step" : undefined}
                aria-label={t(`setup.step.${candidate}`)}
                onClick={() => onStep(candidate)}
                className={cx(
                  "flex w-full min-w-0 items-center gap-2.5 rounded-xl text-start outline-none focus-visible:ring-[3px] focus-visible:ring-sky/40 md:px-2.5 md:py-1.5",
                  active ? "md:bg-parchment-elevated md:shadow-md" : "md:hover:bg-vellum",
                )}
              >
                <span
                  aria-hidden="true"
                  className={cx(
                    "grid h-2 w-full flex-none place-items-center rounded-full text-[12.5px] font-extrabold md:size-7",
                    active ? "pcr-pill-sky" : done ? "pcr-pill-mint" : "bg-vellum text-ink-soft",
                  )}
                >
                  <span className="hidden md:block">{done ? <Check size={15} strokeWidth={3} /> : index + 1}</span>
                </span>
                <span className={cx("pcr-display hidden min-w-0 truncate text-[14px] md:block", active ? "text-ink" : "text-ink-soft")}>{t(`setup.step.${candidate}`)}</span>
              </button>
            </li>
          );
        })}
      </ol>
    </nav>
  );
}

type PendingLeave =
  | { kind: "step"; step: SetupStep }
  | { kind: "close" }
  | { kind: "project"; projectId: ProjectId }
  | { kind: "newProject" };

export function SetupWizardModal(): ReactElement {
  const { t } = useI18n();
  const unsavedTitleId = useId();
  const open = useSetupWizard((state) => state.open);
  const step = useSetupWizard((state) => state.step);
  const projectId = useSetupWizard((state) => state.projectId);
  const goTo = useSetupWizard((state) => state.goTo);
  const close = useSetupWizard((state) => state.close);
  const finish = useSetupWizard((state) => state.finish);
  const chooseProject = useSetupWizard((state) => state.chooseProject);
  const leaveForProject = useSetupWizard((state) => state.leaveForProject);
  const snapshot = useGuildStore((state) => state.snapshot);
  const canBuild = useGuildStore((state) => state.capabilities.buildEdit);
  const [dirty, setDirty] = useState(false);
  const [pendingLeave, setPendingLeave] = useState<PendingLeave | null>(null);
  const top = useRef<HTMLDivElement>(null);
  const pods = activePods(snapshot);
  const pod = pods.find(({ id }) => id === projectId) ?? null;
  const onDirty = useCallback((value: boolean) => setDirty(value), []);
  const guardDirty = step === "project" && dirty;

  // The chosen project can disappear while setup is open (put in storage, another session).
  useEffect(() => {
    const first = pods[0];
    if (open && pod === null && first) chooseProject(first.id);
  }, [open, pod, pods, chooseProject]);

  useEffect(() => {
    top.current?.scrollIntoView({ block: "start" });
  }, [step]);

  useEffect(() => {
    if (!guardDirty || !open) setPendingLeave(null);
  }, [guardDirty, open]);

  const requestStep = (target: SetupStep): void => {
    if (target === step) return;
    if (guardDirty) {
      setPendingLeave({ kind: "step", step: target });
      return;
    }
    goTo(target);
  };

  const requestClose = (): void => {
    if (guardDirty) {
      setPendingLeave({ kind: "close" });
      return;
    }
    close();
  };

  const requestProject = (targetId: ProjectId): void => {
    if (targetId === projectId) return;
    if (guardDirty) {
      setPendingLeave({ kind: "project", projectId: targetId });
      return;
    }
    chooseProject(targetId);
  };

  const requestNewProject = (): void => {
    if (guardDirty) {
      setPendingLeave({ kind: "newProject" });
      return;
    }
    leaveForProject();
    beginProjectCarpetPlacement();
  };

  const confirmDiscard = (): void => {
    const action = pendingLeave;
    setPendingLeave(null);
    setDirty(false);
    if (!action) return;
    switch (action.kind) {
      case "step":
        goTo(action.step);
        return;
      case "close":
        close();
        return;
      case "project":
        chooseProject(action.projectId);
        return;
      case "newProject":
        leaveForProject();
        beginProjectCarpetPlacement();
        return;
    }
  };

  const back = neighbourStep(step, -1);
  const next = neighbourStep(step, 1);
  const needsPod = <StepNote>{t("setup.project.none")}</StepNote>;

  const body = (): ReactElement => {
    switch (step) {
      case "welcome":
        return <WelcomeStep />;
      case "clis":
        return <ClisStep />;
      case "project":
        return <ProjectStep onDirty={onDirty} onChooseProject={requestProject} onNewProject={requestNewProject} />;
      case "agents":
        return pod ? <AgentsStep pod={pod} /> : needsPod;
      case "personas":
        return pod ? <PersonasStep pod={pod} /> : needsPod;
      case "safety":
        return pod ? <SafetyStep pod={pod} /> : needsPod;
      case "test":
        return pod ? <TestStep key={pod.id} pod={pod} /> : needsPod;
      case "finish":
        return <FinishStep pod={pod} />;
    }
  };

  return (
    <GuildModal
      open={open}
      onClose={requestClose}
      size="xl"
      fixedHeight
      closeOnBackdrop={false}
      tone="gold"
      title={t("setup.title")}
      footer={
        <div className="flex w-full min-w-0 flex-col gap-1.5">
          {pendingLeave ? (
            <div role="alertdialog" aria-labelledby={unsavedTitleId} className={cx("flex min-w-0 flex-wrap items-center gap-2 rounded-xl border border-rose/80 bg-rose/10 px-2.5 py-1.5", toneClass("rose"))}>
              <AlertTriangle size={14} strokeWidth={2.4} aria-hidden="true" className="flex-none text-rose-deep" />
              <p id={unsavedTitleId} className="min-w-0 flex-1 basis-48 text-[12px] font-bold leading-snug text-rose-deep">
                {t("setup.project.unsavedConfirm")}
              </p>
              <div className="flex flex-none items-center gap-1.5">
                <GuildButton size="xs" variant="ghost" onClick={() => setPendingLeave(null)}>
                  {t("setup.project.keepEditing")}
                </GuildButton>
                <GuildButton size="xs" variant="rose" onClick={confirmDiscard}>
                  {t("setup.project.discardChanges")}
                </GuildButton>
              </div>
            </div>
          ) : null}
          <div className="flex w-full min-w-0 flex-wrap items-center gap-2">
            {back ? (
              <GuildButton size="sm" variant="ghost" leadingIcon={<ArrowLeft />} onClick={() => requestStep(back)}>
                {t("common.back")}
              </GuildButton>
            ) : (
              <GuildButton size="sm" variant="ghost" onClick={() => void finish()}>
                {t("setup.skip")}
              </GuildButton>
            )}
            <span className="ms-auto flex min-w-0 flex-wrap items-center justify-end gap-2">
              {guardDirty && !pendingLeave ? <span className="text-[12.5px] font-bold text-ink-soft">{t("setup.project.unsaved")}</span> : null}
              {next ? (
                <>
                  <GuildButton size="sm" variant="ghost" onClick={close}>
                    {t("setup.later")}
                  </GuildButton>
                  <GuildButton size="sm" variant="gold" trailingIcon={<ArrowRight />} onClick={() => requestStep(next)}>
                    {t("setup.next")}
                  </GuildButton>
                </>
              ) : (
                <>
                  {canBuild ? (
                    <GuildButton
                      size="sm"
                      variant="wood"
                      leadingIcon={<Hammer />}
                      onClick={() => {
                        void finish();
                        useUiStore.getState().setBuildMode(true);
                      }}
                    >
                      {t("setup.finish.build")}
                    </GuildButton>
                  ) : null}
                  <GuildButton size="sm" variant="gold" leadingIcon={<DoorOpen />} onClick={() => void finish()}>
                    {t("setup.finish.enter")}
                  </GuildButton>
                </>
              )}
            </span>
          </div>
        </div>
      }
    >
      <div ref={top} className="grid min-w-0 scroll-mt-4 gap-5 md:grid-cols-[12.5rem_minmax(0,1fr)]">
        <StepRail step={step} onStep={requestStep} />
        {body()}
      </div>
    </GuildModal>
  );
}

export default SetupWizardModal;
