/**
 * Destructive actions for one project: shelving it into Project Storage (restorable), behind a confirmation.
 * Desktop shelves the whole pod in one daemon call; elsewhere it falls back to lifting each anchoring desk.
 */
import type { ProjectPod } from "@acr/shared-types";
import { Archive, TriangleAlert } from "lucide-react";
import type { ReactElement } from "react";
import { useId, useMemo, useState } from "react";

import { useI18n } from "../../i18n";
import { isProjectAnchorKind } from "../../services";
import { useGuildStore } from "../../stores";
import { GuildButton, cx, pushToast, toneClass } from "../../ui";
import { ShowcaseSection } from "./ShowcaseSection";

export interface ProjectDangerZoneProps {
  pod: ProjectPod;
  /** Build Mode (and so removing desks) needs the campus canvas. */
  canBuild: boolean;
  onOpenStorage: () => void;
}

export function ProjectDangerZone({ pod, canBuild, onOpenStorage }: ProjectDangerZoneProps): ReactElement {
  const { t } = useI18n();
  const titleId = useId();
  const buildEdit = useGuildStore((state) => state.capabilities.buildEdit);
  const objects = useGuildStore((state) => state.snapshot?.objects);
  const orphanDesk = useGuildStore((state) => state.orphanDesk);
  const shelveProjectPod = useGuildStore((state) => state.shelveProjectPod);
  const shelveDirect = useGuildStore((state) => state.capabilities.projectEdit && state.capabilities.projectRepoPathEdit);
  const [confirming, setConfirming] = useState(false);
  const [busy, setBusy] = useState(false);
  // A project is shelved by taking away every desk and carpet that anchors it to the floor.
  const anchors = useMemo(() => (objects ?? []).filter((object) => object.projectId === pod.id && isProjectAnchorKind(object.kind)), [objects, pod.id]);
  const shelved = pod.orphanedAt !== null;
  const available = shelveDirect || (buildEdit && canBuild && anchors.length > 0);

  const shelve = async (): Promise<void> => {
    if (busy) return;
    setBusy(true);
    try {
      if (shelveDirect) {
        if (await shelveProjectPod(pod.id)) pushToast({ tone: "success", title: t("projectSettings.shelve.done") });
      } else {
        for (const anchor of anchors) await orphanDesk(anchor.id);
      }
    } finally {
      setBusy(false);
      setConfirming(false);
    }
  };

  return (
    <ShowcaseSection title={t("projectSettings.tab.dangerZone")} icon={<TriangleAlert size={16} />}>
      <div
        className={cx(
          "flex flex-col gap-2 rounded-2xl border-2 p-3",
          shelved ? "border-oak/50 bg-vellum/60" : cx("border-rose/70 bg-rose/8", toneClass("rose")),
        )}
      >
        <h4 className={cx("pcr-display flex items-center gap-1.5 text-[14px]", shelved ? "text-ink" : "text-rose-deep")}>
          <Archive size={15} aria-hidden="true" className={shelved ? "text-oak" : undefined} />
          {t(shelved ? "projectSettings.dangerZone.shelved.title" : "projectSettings.dangerZone.shelve.title")}
        </h4>
        {shelved ? (
          <>
            <p className="text-[12.5px] leading-snug text-ink-soft">{t("showcase.archivedNote")}</p>
            {canBuild ? (
              <GuildButton size="sm" variant="wood" leadingIcon={<Archive />} className="self-start" onClick={onOpenStorage}>
                {t("showcase.openStorage")}
              </GuildButton>
            ) : null}
          </>
        ) : (
          <>
            <p className="text-[12.5px] leading-snug text-ink-soft">{t("projectSettings.dangerZone.shelve.body", { name: pod.name })}</p>
            {confirming ? (
              <div role="alertdialog" aria-labelledby={titleId} className="flex flex-col gap-2 rounded-xl border-2 border-rose bg-rose/10 p-2.5">
                <p id={titleId} className="text-[12.5px] font-bold leading-snug text-rose-deep">
                  {t("projectSettings.dangerZone.shelve.confirm", { name: pod.name })}
                </p>
                <div className="flex flex-wrap gap-2">
                  <GuildButton size="sm" variant="rose" loading={busy} leadingIcon={<Archive />} onClick={() => void shelve()}>
                    {t("projectSettings.dangerZone.shelve.confirmButton")}
                  </GuildButton>
                  <GuildButton size="sm" variant="ghost" disabled={busy} onClick={() => setConfirming(false)}>
                    {t("common.cancel")}
                  </GuildButton>
                </div>
              </div>
            ) : (
              <GuildButton size="sm" variant="rose" leadingIcon={<Archive />} disabled={!available} className="self-start" onClick={() => setConfirming(true)}>
                {t("projectSettings.dangerZone.shelve.button")}
              </GuildButton>
            )}
            {available ? null : <p role="note" className="text-[11.5px] leading-snug text-ink-muted">{t("projectSettings.dangerZone.shelve.unavailable")}</p>}
          </>
        )}
      </div>
    </ShowcaseSection>
  );
}
