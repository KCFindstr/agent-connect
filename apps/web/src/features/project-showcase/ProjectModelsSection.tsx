/** The model each CLI's new agents start with in this project, over the guild's choice in Settings. Shown where agents can be added. */
import type { ProjectPod } from "@acr/shared-types";
import { Cpu } from "lucide-react";
import type { ReactElement } from "react";

import { useI18n } from "../../i18n";
import { useGuildStore } from "../../stores";
import { ModelDefaultsFields } from "../agents";
import { ShowcaseSection } from "./ShowcaseSection";

export function ProjectModelsSection({ pod }: { pod: ProjectPod }): ReactElement | null {
  const { t } = useI18n();
  const shown = useGuildStore((state) => state.capabilities.seatLifecycle);
  const guild = useGuildStore((state) => state.settings?.defaultModels);
  const updateProject = useGuildStore((state) => state.updateProject);
  if (!shown) return null;
  return (
    <ShowcaseSection title={t("settings.models.title")} description={t("showcase.models.description")} icon={<Cpu size={16} />}>
      <ModelDefaultsFields
        value={pod.defaultModels}
        inherited={guild}
        disabled={pod.orphanedAt !== null}
        onChange={(defaultModels) => void updateProject({ projectId: pod.id, defaultModels })}
      />
    </ShowcaseSection>
  );
}
