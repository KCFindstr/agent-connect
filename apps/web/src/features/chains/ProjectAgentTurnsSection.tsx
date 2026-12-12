/** Whether agents of this project may start each other's turns, how fast, and what is going on now. */
import { DEFAULT_AUTO_WAKE_SETTINGS, type ProjectPod } from "@acr/shared-types";
import { MessagesSquare } from "lucide-react";
import type { ReactElement } from "react";

import { useI18n } from "../../i18n";
import { useGuildStore } from "../../stores";
import { GuildSelect, GuildToggle } from "../../ui";
import { ProjectAutoWakeFields } from "../auto-wake";
import { ShowcaseSection } from "../project-showcase/ShowcaseSection";
import type { AgentTurnRules } from "../shared/chainsWire";
import { agentTurnRules } from "../shared/chainsWire";
import { ChainList } from "./ChainList";
import { rateChoices } from "./chainMath";

const NO_LIMIT = "none";

export function ProjectAgentTurnsSection({ pod }: { pod: ProjectPod }): ReactElement | null {
  const { t } = useI18n();
  const supported = useGuildStore((state) => state.capabilities.agentChains);
  const editable = useGuildStore((state) => state.capabilities.projectEdit);
  const desktopAuthority = useGuildStore((state) => state.capabilities.desktopAuthority);
  const settings = useGuildStore((state) => state.settings);
  const seats = useGuildStore((state) => state.snapshot?.seats ?? []);
  const updateProject = useGuildStore((state) => state.updateProject);
  const rules = agentTurnRules(pod);
  if (!supported || rules === null) return null;
  const disabled = !editable || pod.orphanedAt !== null;
  const save = (patch: Partial<AgentTurnRules>): void => void updateProject({ projectId: pod.id, ...patch });
  const rate = rules.agentTurnsPerMinute;

  return (
    <ShowcaseSection title={t("chains.section.title")} icon={<MessagesSquare size={16} />} description={t("chains.section.description")}>
      <GuildToggle
        checked={rules.agentWakes}
        disabled={disabled}
        label={t("chains.allow")}
        description={t(rules.agentWakes ? "chains.allow.on" : "chains.allow.off")}
        onChange={(agentWakes) => save({ agentWakes })}
      />
      <GuildSelect<string>
        label={t("chains.rate")}
        description={rate === null ? undefined : t("chains.rate.limited")}
        value={rate === null ? NO_LIMIT : String(rate)}
        disabled={disabled || !rules.agentWakes}
        options={[
          ...rateChoices(rate).map((value) => ({ value: String(value), label: t("chains.rate.perMinute", { count: value }) })),
          { value: NO_LIMIT, label: t("chains.rate.none") },
        ]}
        onChange={(value) => save({ agentTurnsPerMinute: value === NO_LIMIT ? null : Number(value) })}
      />
      <ProjectAutoWakeFields
        pod={pod}
        guild={settings?.autoWake ?? DEFAULT_AUTO_WAKE_SETTINGS}
        seats={seats}
        disabled={disabled || !desktopAuthority || !rules.agentWakes}
        onChange={(autoWake) => void updateProject({ projectId: pod.id, autoWake })}
      />
      <ChainList projectId={pod.id} />
    </ShowcaseSection>
  );
}
