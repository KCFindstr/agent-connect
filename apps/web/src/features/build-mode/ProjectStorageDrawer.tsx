/**
 * Project Storage shelf: pods whose last anchor (coding desk or Project Carpet) was removed. Nothing is
 * ever cascade-deleted: seats, chat, quests, and artifacts wait here until the project is restored
 * onto a free anchor.
 */
import type { ObjectId, ProjectPod } from "@acr/shared-types";
import { Archive, Hammer, HeartHandshake, Undo2 } from "lucide-react";
import type { ReactElement } from "react";
import { useMemo, useState } from "react";

import { useI18n } from "../../i18n";
import { isProjectAnchorKind } from "../../services";
import { useGuildStore, useUiStore } from "../../stores";
import { GuildBadge, GuildButton, GuildDrawer, GuildSelect, PodShapeGlyph, pushToast } from "../../ui";
import { useFormatters } from "../shared/format";
import { useDesktopCampusReady } from "./campusReadiness";

function StoredProjectCard({
  pod,
  freeDeskIds,
  canMutate,
}: {
  pod: ProjectPod;
  freeDeskIds: readonly ObjectId[];
  canMutate: boolean;
}): ReactElement {
  const { t } = useI18n();
  const { relative } = useFormatters();
  const seats = useGuildStore((state) => state.snapshot?.seats);
  const board = useGuildStore((state) => state.whiteboardsByProject[pod.id]);
  const objects = useGuildStore((state) => state.snapshot?.objects);
  const restoreProjectFromStorage = useGuildStore((state) => state.restoreProjectFromStorage);
  const [deskId, setDeskId] = useState<ObjectId | null>(freeDeskIds[0] ?? null);
  const [busy, setBusy] = useState(false);
  const seatCount = (seats ?? []).filter((seat) => seat.projectId === pod.id && seat.lifecycleState !== "retired").length;
  const chosenDesk = deskId !== null && freeDeskIds.includes(deskId) ? deskId : (freeDeskIds[0] ?? null);

  const deskLabel = (id: ObjectId): string => {
    const desk = objects?.find((object) => object.id === id);
    const label = typeof desk?.metadata.label === "string" ? desk.metadata.label : t(`campus.station.${desk?.kind ?? "coding_desk"}`);
    return desk ? `${label} (${desk.gx}, ${desk.gz})` : id;
  };

  const restore = async (): Promise<void> => {
    if (!canMutate || !chosenDesk) return;
    setBusy(true);
    await restoreProjectFromStorage(pod.id, chosenDesk);
    setBusy(false);
  };

  const placeDesk = (): void => {
    if (!canMutate) return;
    const ui = useUiStore.getState();
    ui.setProjectStorageOpen(false);
    ui.setBuildMode(true);
    ui.setBuildDraft({ assetId: "coding_desk", stationKind: "coding_desk", rot: 0, movingObjectId: null });
    pushToast({ tone: "info", title: t("build.storage.title"), message: t("build.storage.placeHint", { name: pod.name }) });
  };

  return (
    <li className="flex flex-col gap-2 rounded-2xl border-2 border-gold/60 bg-parchment-elevated p-3">
      <header className="flex items-center gap-2">
        <PodShapeGlyph pod={pod} size={26} />
        <div className="min-w-0 flex-1">
          <p className="pcr-display truncate text-[14px] text-ink">{pod.name}</p>
          <p className="truncate font-mono text-[11.5px] text-ink-muted" title={pod.repoPath ?? undefined}>
            {pod.repoPath ?? t("projectTalk.noRepo")}
          </p>
        </div>
        <span className="flex-none text-[11px] text-ink-muted">{t("build.storage.shelved", { time: relative(pod.orphanedAt) })}</span>
      </header>
      <div className="flex flex-wrap gap-1.5">
        <GuildBadge size="sm" tone="mint" variant="outline">{t("build.storage.seats", { count: seatCount })}</GuildBadge>
        <GuildBadge size="sm" tone="sky" variant="outline">{t("build.storage.quests", { count: board?.tasks.length ?? 0 })}</GuildBadge>
        <GuildBadge size="sm" tone="lavender" variant="outline">{t("build.storage.artifacts", { count: board?.artifacts.length ?? 0 })}</GuildBadge>
        <GuildBadge size="sm" tone="gold" variant="outline">{t("build.storage.posts", { count: board?.guildPosts.length ?? 0 })}</GuildBadge>
      </div>
      {freeDeskIds.length > 0 && chosenDesk ? (
        <div className="flex flex-wrap items-end gap-2">
          <GuildSelect
            size="sm"
            label={t("build.storage.pickDesk")}
            value={chosenDesk}
            onChange={setDeskId}
            options={freeDeskIds.map((id) => ({ value: id, label: deskLabel(id) }))}
            className="min-w-0 flex-1"
          />
          <GuildButton size="sm" variant="mint" leadingIcon={<Undo2 />} loading={busy} disabled={!canMutate || busy} onClick={() => void restore()}>
            {t("build.storage.restore")}
          </GuildButton>
        </div>
      ) : (
        <div className="flex flex-wrap items-center gap-2">
          <p className="min-w-0 flex-1 text-[12px] text-ink-muted">{t("build.storage.noFreeDesk")}</p>
          <GuildButton size="sm" variant="gold" leadingIcon={<Hammer />} disabled={!canMutate} onClick={placeDesk}>
            {t("build.storage.placeDesk")}
          </GuildButton>
        </div>
      )}
    </li>
  );
}

export function ProjectStorageDrawer(): ReactElement {
  const { t } = useI18n();
  const open = useUiStore((state) => state.projectStorageOpen);
  const setOpen = useUiStore((state) => state.setProjectStorageOpen);
  const orphaned = useGuildStore((state) => state.orphanedProjects);
  const objects = useGuildStore((state) => state.snapshot?.objects);
  const editable = useGuildStore((state) => state.capabilities.buildEdit);
  const campusReady = useDesktopCampusReady();
  const canMutate = editable && campusReady;
  const freeDeskIds = useMemo(
    () => (objects ?? []).filter((object) => isProjectAnchorKind(object.kind) && object.projectId === null).map((object) => object.id),
    [objects],
  );

  return (
    <GuildDrawer
      open={open}
      onClose={() => setOpen(false)}
      title={t("build.storage.title")}
      subtitle={t("build.storage.subtitle", { count: orphaned.length })}
      icon={<Archive size={20} />}
      defaultWidth={440}
      bodyClassName="flex flex-col gap-3"
    >
      <div role="note" className="flex items-start gap-2 rounded-2xl border-2 border-mint/60 bg-mint/10 px-3 py-2">
        <HeartHandshake size={18} aria-hidden="true" className="mt-0.5 flex-none text-mint-deep" />
        <p className="text-[12.5px] font-bold leading-snug text-ink">{t("build.storage.reassurance")}</p>
      </div>
      {orphaned.length === 0 ? (
        <p className="py-8 text-center text-[13px] text-ink-muted">{t("build.storage.empty")}</p>
      ) : (
        <ul aria-label={t("build.storage.title")} className="flex flex-col gap-2.5">
          {orphaned.map((pod) => (
            <StoredProjectCard key={pod.id} pod={pod} freeDeskIds={freeDeskIds} canMutate={canMutate} />
          ))}
        </ul>
      )}
    </GuildDrawer>
  );
}
