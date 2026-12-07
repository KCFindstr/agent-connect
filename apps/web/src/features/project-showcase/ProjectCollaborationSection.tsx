/** Collaboration controls for one project: how its agents work together, and which seat coordinates Project Talk. */
import type { ProjectPod } from "@acr/shared-types";
import { Crown, Handshake } from "lucide-react";
import type { ReactElement } from "react";
import { useMemo, useState } from "react";

import { useI18n } from "../../i18n";
import { seatsInPod, useGuildStore } from "../../stores";
import type { GuildSelectOption } from "../../ui";
import { GuildSelect, pushToast } from "../../ui";
import { CollaborationModeSwitcher } from "../project-talk";
import { ShowcaseSection } from "./ShowcaseSection";

/** Stands for "no coordinator chosen": the daemon then falls back to the project lead. */
const AUTO_COORDINATOR = "auto:project-lead";

export function ProjectCollaborationModeSection({ pod }: { pod: ProjectPod }): ReactElement {
  const { t } = useI18n();
  return (
    <ShowcaseSection title={t("collaborationMode.label")} icon={<Handshake size={16} />}>
      <CollaborationModeSwitcher pod={pod} showHeading={false} />
    </ShowcaseSection>
  );
}

export function ProjectCoordinatorSection({ pod }: { pod: ProjectPod }): ReactElement {
  const { t } = useI18n();
  const snapshot = useGuildStore((state) => state.snapshot);
  const editable = useGuildStore((state) => state.capabilities.projectEdit);
  const setProjectCoordinator = useGuildStore((state) => state.setProjectCoordinator);
  const seats = useMemo(() => seatsInPod(snapshot, pod.id), [snapshot, pod.id]);
  const [busy, setBusy] = useState(false);
  const chosen = seats.some((seat) => seat.seatId === pod.coordinatorSeatId) ? pod.coordinatorSeatId : null;
  const options: GuildSelectOption<string>[] = [
    { value: AUTO_COORDINATOR, label: t("projectSettings.coordinator.auto") },
    ...seats.map((seat) => ({ value: seat.seatId, label: seat.displayName })),
  ];

  const choose = async (next: string): Promise<void> => {
    if (busy) return;
    const seatId = next === AUTO_COORDINATOR ? null : next;
    setBusy(true);
    try {
      const updated = await setProjectCoordinator(pod.id, seatId);
      if (!updated) return;
      const name = seats.find((seat) => seat.seatId === seatId)?.displayName ?? seatId ?? "";
      pushToast({ tone: "success", title: seatId === null ? t("projectSettings.coordinator.cleared") : t("projectSettings.coordinator.saved", { name }) });
    } finally {
      setBusy(false);
    }
  };

  return (
    <ShowcaseSection title={t("projectSettings.coordinator.label")} icon={<Crown size={16} />} description={t("projectSettings.coordinator.description")}>
      <GuildSelect<string>
        aria-label={t("projectSettings.coordinator.label")}
        value={chosen ?? AUTO_COORDINATOR}
        options={options}
        disabled={!editable || busy || pod.orphanedAt !== null || seats.length === 0}
        description={seats.length === 0 ? t("projectSettings.coordinator.none") : undefined}
        onChange={(next) => void choose(next)}
      />
    </ShowcaseSection>
  );
}
