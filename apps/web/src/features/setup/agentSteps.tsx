/** Setup steps about the chosen project's agents: who, how they talk, and what they may do without asking. */
import type { ApprovalMode, ProjectPod, SeatInstance } from "@acr/shared-types";
import { ShieldAlert, ShieldCheck, UserPlus } from "lucide-react";
import type { ReactElement, ReactNode } from "react";
import { useState } from "react";

import { useI18n } from "../../i18n";
import { healthFor, useGuildStore, useHarnessHealth } from "../../stores";
import { useTrustReview } from "../../stores/trustReviewStore";
import { CharacterPortraitFrame, GuildBadge, GuildButton, GuildSelect, cx } from "../../ui";
import { AddAgentModal, AgentEditSection, SeatModelButton } from "../agents";
import { LaunchRejectionNote, isUsable } from "../harness";
import { PersonaSection } from "../persona";
import { SMART_MODE, approvalChoices, approvalEffectText, smartApprovalOf, smartBlockText } from "../shared/approvalModes";
import { isProjectTrusted, modeNeedsTrust } from "../shared/projectTrust";
import { StepFrame, StepNote } from "./StepFrame";
import { podSeats } from "./setupModel";

export interface AgentStepProps {
  pod: ProjectPod;
}

function SeatRow({ seat, children }: { seat: SeatInstance; children: ReactNode }): ReactElement {
  const { t } = useI18n();
  return (
    <li className="flex min-w-0 flex-wrap items-start gap-x-4 gap-y-2 rounded-2xl bg-vellum/55 p-3">
      <CharacterPortraitFrame family={seat.canonicalModelFamily} name={seat.displayName} seatRole={seat.seatRole} size={64} />
      <div className="flex min-w-0 flex-1 basis-64 flex-col gap-2">
        <div className="flex min-w-0 flex-wrap items-baseline gap-x-2">
          <span className="pcr-display truncate text-[15px] text-ink">{seat.displayName}</span>
          <span className="truncate text-[12.5px] text-ink-muted">
            {t(`settings.harness.name.${seat.harness}`)} · {t(`seat.role.${seat.seatRole}`)}
          </span>
        </div>
        {children}
      </div>
    </li>
  );
}

export function AgentsStep({ pod }: AgentStepProps): ReactElement {
  const { t } = useI18n();
  const snapshot = useGuildStore((state) => state.snapshot);
  const canAdd = useGuildStore((state) => state.capabilities.seatLifecycle && state.transportMode !== "companion");
  const health = useHarnessHealth((state) => state.health);
  const [adding, setAdding] = useState(false);
  const seats = podSeats(snapshot, pod.id);
  return (
    <StepFrame heading={t("setup.agents.heading", { pod: pod.name })} body={t("setup.agents.body")}>
      {seats.length === 0 ? <StepNote>{t("setup.agents.none")}</StepNote> : null}
      <ul className="flex min-w-0 flex-col gap-2.5">
        {seats.map((seat) => (
          <SeatRow key={seat.seatId} seat={seat}>
            <SeatModelButton seat={seat} className="self-start" />
            {health !== null && seat.harness !== "byok" && !isUsable(healthFor(health, seat.harness)) ? (
              <p className="text-[12.5px] font-bold leading-snug text-ink">{t("setup.agents.asleep")}</p>
            ) : null}
            <LaunchRejectionNote seat={seat} action={false} />
            <AgentEditSection seat={seat} />
          </SeatRow>
        ))}
      </ul>
      {canAdd ? (
        <GuildButton size="sm" variant="sky" leadingIcon={<UserPlus />} className="self-start" onClick={() => setAdding(true)}>
          {t("agents.add")}
        </GuildButton>
      ) : null}
      <AddAgentModal open={adding} onClose={() => setAdding(false)} pod={pod} />
    </StepFrame>
  );
}

export function PersonasStep({ pod }: AgentStepProps): ReactElement {
  const { t } = useI18n();
  const snapshot = useGuildStore((state) => state.snapshot);
  const seats = podSeats(snapshot, pod.id);
  return (
    <StepFrame heading={t("setup.personas.heading")} body={t("setup.personas.body")}>
      {seats.length === 0 ? <StepNote>{t("setup.agents.none")}</StepNote> : null}
      <ul className="flex min-w-0 flex-col gap-2.5">
        {seats.map((seat) => (
          <SeatRow key={seat.seatId} seat={seat}>
            <PersonaSection seat={seat} />
          </SeatRow>
        ))}
      </ul>
    </StepFrame>
  );
}

export function SafetyStep({ pod }: AgentStepProps): ReactElement {
  const { t, locale } = useI18n();
  const snapshot = useGuildStore((state) => state.snapshot);
  const canTrust = useGuildStore((state) => state.capabilities.workspaceTrust);
  const setSeatApprovalMode = useGuildStore((state) => state.setSeatApprovalMode);
  const health = useHarnessHealth((state) => state.health);
  const smartFor = (seat: SeatInstance) => smartApprovalOf(seat) ?? smartApprovalOf(healthFor(health, seat.harness));
  const review = useTrustReview((state) => state.open);
  const seats = podSeats(snapshot, pod.id);
  const trusted = isProjectTrusted(pod);
  return (
    <StepFrame heading={t("setup.safety.heading")} body={t("setup.safety.body")}>
      <div className={cx("flex min-w-0 flex-wrap items-center gap-3 rounded-2xl border-2 p-3", trusted ? "border-mint/60 bg-mint/8" : "border-gold/50 bg-vellum/55")}>
        {trusted ? <ShieldCheck size={24} aria-hidden="true" className="flex-none text-mint-deep" /> : <ShieldAlert size={24} aria-hidden="true" className="flex-none text-ink-soft" />}
        <div className="min-w-0 flex-1 basis-56">
          <p className="pcr-display text-[14px] leading-tight text-ink">{t("setup.safety.folder")}</p>
          <p className="truncate font-mono text-[12px] text-ink-soft" title={pod.repoPath ?? undefined}>{pod.repoPath ?? t("setup.project.noFolder")}</p>
          <p className="text-[13px] leading-snug text-ink">{t(trusted ? "setup.safety.trusted" : "setup.safety.untrusted")}</p>
        </div>
        {canTrust && pod.repoPath && !trusted ? (
          <GuildButton size="sm" variant="mint" leadingIcon={<ShieldCheck />} onClick={() => review(pod.id)}>
            {t("setup.safety.review")}
          </GuildButton>
        ) : null}
      </div>
      <ul className="flex min-w-0 flex-col gap-2.5">
        {seats.map((seat) => {
          const effect = approvalEffectText(healthFor(health, seat.harness), seat.approvalMode, t, locale);
          return (
            <SeatRow key={seat.seatId} seat={seat}>
              {seat.approvalMode === "full_control" ? (
                <>
                  <GuildBadge tone="rose" className="self-start">{t("approvalMode.full_control")}</GuildBadge>
                  {effect ? <p className="text-[12px] leading-snug text-ink-muted">{effect}</p> : null}
                </>
              ) : (
                <GuildSelect<ApprovalMode>
                  size="sm"
                  className="max-w-[20rem]"
                  aria-label={t("approvalMode.label")}
                  description={effect}
                  value={seat.approvalMode}
                  options={approvalChoices(smartFor(seat), seat.approvalMode).map((value) => ({ value, label: t(`approvalMode.${value}`), disabled: modeNeedsTrust(value, trusted) || (value === SMART_MODE && smartBlockText(smartFor(seat)) !== null) }))}
                  onChange={(mode) => void setSeatApprovalMode(seat.seatId, mode)}
                />
              )}
            </SeatRow>
          );
        })}
      </ul>
      <p className="text-[12.5px] leading-snug text-ink-muted">{t("setup.safety.full")}</p>
    </StepFrame>
  );
}
