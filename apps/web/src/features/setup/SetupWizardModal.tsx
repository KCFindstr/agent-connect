/** First-run setup: CLIs, project, agents, personas, safety and a test prompt, one step at a time. Reopens from Settings. */
import { ArrowLeft, ArrowRight, Check, DoorOpen, Hammer } from "lucide-react";
import type { ReactElement } from "react";
import { useCallback, useEffect, useRef, useState } from "react";

import { useI18n } from "../../i18n";
import { useGuildStore, useUiStore } from "../../stores";
import type { SetupStep } from "../../stores/setupWizardStore";
import { SETUP_STEPS, useSetupWizard } from "../../stores/setupWizardStore";
import { GuildButton, GuildModal, cx } from "../../ui";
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

export function SetupWizardModal(): ReactElement {
  const { t } = useI18n();
  const open = useSetupWizard((state) => state.open);
  const step = useSetupWizard((state) => state.step);
  const projectId = useSetupWizard((state) => state.projectId);
  const goTo = useSetupWizard((state) => state.goTo);
  const close = useSetupWizard((state) => state.close);
  const finish = useSetupWizard((state) => state.finish);
  const chooseProject = useSetupWizard((state) => state.chooseProject);
  const snapshot = useGuildStore((state) => state.snapshot);
  const canBuild = useGuildStore((state) => state.capabilities.buildEdit);
  const [dirty, setDirty] = useState(false);
  const top = useRef<HTMLDivElement>(null);
  const pods = activePods(snapshot);
  const pod = pods.find(({ id }) => id === projectId) ?? null;
  const onDirty = useCallback((value: boolean) => setDirty(value), []);

  // The chosen project can disappear while setup is open (put in storage, another session).
  useEffect(() => {
    const first = pods[0];
    if (open && pod === null && first) chooseProject(first.id);
  }, [open, pod, pods, chooseProject]);

  useEffect(() => {
    top.current?.scrollIntoView({ block: "start" });
  }, [step]);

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
        return <ProjectStep onDirty={onDirty} />;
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
      onClose={close}
      size="xl"
      fixedHeight
      closeOnBackdrop={false}
      tone="gold"
      title={t("setup.title")}
      footer={
        <div className="flex w-full min-w-0 flex-wrap items-center gap-2">
          {back ? (
            <GuildButton size="sm" variant="ghost" leadingIcon={<ArrowLeft />} onClick={() => goTo(back)}>
              {t("common.back")}
            </GuildButton>
          ) : (
            <GuildButton size="sm" variant="ghost" onClick={() => void finish()}>
              {t("setup.skip")}
            </GuildButton>
          )}
          <span className="ms-auto flex min-w-0 flex-wrap items-center justify-end gap-2">
            {dirty ? <span className="text-[12.5px] font-bold text-ink-soft">{t("setup.project.unsaved")}</span> : null}
            {next ? (
              <>
                <GuildButton size="sm" variant="ghost" onClick={close}>
                  {t("setup.later")}
                </GuildButton>
                <GuildButton size="sm" variant="gold" trailingIcon={<ArrowRight />} disabled={dirty} onClick={() => goTo(next)}>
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
      }
    >
      <div ref={top} className="grid min-w-0 scroll-mt-4 gap-5 md:grid-cols-[12.5rem_minmax(0,1fr)]">
        <StepRail step={step} onStep={(target) => (dirty ? undefined : goTo(target))} />
        {body()}
      </div>
    </GuildModal>
  );
}

export default SetupWizardModal;
