/**
 * Project Showcase & Management: a multi-project selector over one project's live workspace hero,
 * 1-click hand-offs (Project-Talk, Whiteboard, Integrator queue), editable identity & repository,
 * collaboration mode, usage, and its seated agents. Mounted lazily by the app's modal layer on
 * both the campus and the Pocket Companion; every hand-off closes the showcase first.
 */
import type { ProjectId, ProjectPod } from "@acr/shared-types";
import { Archive, Handshake, Plus, ShieldAlert } from "lucide-react";
import type { ReactElement } from "react";
import { useId, useMemo, useState } from "react";

import { useI18n } from "../../i18n";
import { useGuildStore, useUiStore } from "../../stores";
import { GuildAssetIcon, GuildButton, GuildModal, GuildTabPanel } from "../../ui";
import { beginProjectCarpetPlacement } from "../build-mode";
import { ProjectAgentTurnsSection } from "../chains";
import { CollaborationModeSwitcher } from "../project-talk";
import { ProjectActionBar } from "./ProjectActionBar";
import { ProjectApprovalSection } from "./ProjectApprovalSection";
import { identityDraftKey } from "./projectDrafts";
import { ProjectIdentityForm } from "./ProjectIdentityForm";
import { ProjectModelsSection } from "./ProjectModelsSection";
import { useProjectMetrics } from "./projectMetrics";
import { ProjectRosterSection } from "./ProjectRosterSection";
import { ProjectSelectorStrip } from "./ProjectSelectorStrip";
import { ProjectShowcaseHero } from "./ProjectShowcaseHero";
import { ProjectUsageSection } from "./ProjectUsageSection";
import { ProjectWorktreesSection } from "./ProjectWorktreesSection";
import { ShowcaseSection } from "./ShowcaseSection";
import type { ProjectShowcaseNavigator } from "./types";

/** Active projects first (oldest first), then the archived shelf. */
function showcaseOrder(a: ProjectPod, b: ProjectPod): number {
  return Number(a.orphanedAt !== null) - Number(b.orphanedAt !== null) || a.createdAt.localeCompare(b.createdAt);
}

/** Close the showcase, then hand off, so exactly one surface owns the screen. */
function leaveShowcase(handOff: () => void): void {
  useUiStore.getState().closeProjectShowcase();
  handOff();
}

function ArchivedNotice({ canOpenStorage }: { canOpenStorage: boolean }): ReactElement {
  const { t } = useI18n();
  return (
    <div role="note" className="flex flex-wrap items-center gap-2 rounded-2xl border-2 border-dashed border-oak/50 bg-vellum/60 px-3 py-2">
      <Archive size={16} aria-hidden="true" className="flex-none text-oak" />
      <p className="min-w-0 flex-1 text-[12.5px] font-bold leading-snug text-ink-soft">{t("showcase.archivedNote")}</p>
      {canOpenStorage ? (
        <GuildButton size="xs" variant="wood" leadingIcon={<Archive />} onClick={() => leaveShowcase(() => useUiStore.getState().setProjectStorageOpen(true))}>
          {t("showcase.openStorage")}
        </GuildButton>
      ) : null}
    </div>
  );
}

function ProjectSettingsNotice({ pod }: { pod: ProjectPod }): ReactElement | null {
  const { t, locale } = useI18n();
  const canAccept = useGuildStore((state) => state.capabilities.acceptProjectSettingsChange);
  const accept = useGuildStore((state) => state.acceptProjectSettings);
  const [busy, setBusy] = useState(false);
  const settings = pod.projectSettings;
  if (settings?.state !== "changed") return null;

  const hash = settings.currentHash;
  const files = new Intl.ListFormat(locale).format(settings.files);
  const review = async (expectedHash: string): Promise<void> => {
    setBusy(true);
    try {
      await accept(pod.id, expectedHash);
    } finally {
      setBusy(false);
    }
  };

  return (
    <div role="status" className="flex flex-wrap items-center gap-2 rounded-2xl border-2 border-gold/50 bg-vellum/55 px-3 py-2">
      <ShieldAlert size={16} aria-hidden="true" className="flex-none text-oak" />
      <p className="min-w-0 flex-1 basis-56 break-words text-[12.5px] leading-snug text-ink">
        {hash === null ? t("showcase.projectSettings.unreadable") : t("showcase.projectSettings.changed")}
        {files ? <> <span className="font-mono">{files}</span></> : null}
      </p>
      {canAccept && hash !== null ? (
        <GuildButton size="xs" variant="gold" loading={busy} onClick={() => void review(hash)}>
          {t("showcase.projectSettings.accept")}
        </GuildButton>
      ) : null}
    </div>
  );
}

/** Distinct React sibling keys for keyed sections inside `ProjectShowcaseBody`. */
export function showcaseSectionKeys(pod: ProjectPod): {
  settingsNotice: string;
  identity: string;
  approval: string;
  models: string;
} {
  return {
    settingsNotice: `settings-notice:${pod.id}`,
    identity: identityDraftKey(pod),
    approval: `approval:${pod.id}`,
    models: `models:${pod.id}`,
  };
}

function ProjectShowcaseBody({ pod, navigator }: { pod: ProjectPod; navigator: ProjectShowcaseNavigator }): ReactElement | null {
  const { t } = useI18n();
  const metrics = useProjectMetrics(pod);
  if (!metrics) return null;
  const keys = showcaseSectionKeys(pod);

  return (
    <div className="flex flex-col gap-4">
      <ProjectShowcaseHero pod={pod} metrics={metrics} />
      <ProjectSettingsNotice key={keys.settingsNotice} pod={pod} />
      {pod.orphanedAt !== null ? <ArchivedNotice canOpenStorage={navigator.canBuild} /> : null}
      <ProjectActionBar
        pod={pod}
        metrics={metrics}
        onProjectTalk={() => leaveShowcase(() => navigator.openProjectTalk(pod.id))}
        onWhiteboard={() => leaveShowcase(() => useUiStore.getState().openWhiteboard(pod.id))}
        onActions={() => leaveShowcase(() => useUiStore.getState().openProjectActions(pod.id))}
      />
      <div className="grid items-start gap-4 lg:grid-cols-2">
        <div className="flex min-w-0 flex-col gap-4">
          <ProjectIdentityForm key={keys.identity} pod={pod} />
          <ProjectRosterSection pod={pod} onOpenSeat={(seat) => leaveShowcase(() => navigator.openSeat(seat.seatId))} />
          <ProjectApprovalSection key={keys.approval} pod={pod} />
          <ProjectModelsSection key={keys.models} pod={pod} />
        </div>
        <div className="flex min-w-0 flex-col gap-4">
          <ProjectUsageSection metrics={metrics} />
          <ProjectAgentTurnsSection pod={pod} />
          <ProjectWorktreesSection pod={pod} />
          <ShowcaseSection title={t("collaborationMode.label")} icon={<Handshake size={16} />}>
            <CollaborationModeSwitcher pod={pod} showHeading={false} />
          </ShowcaseSection>
        </div>
      </div>
    </div>
  );
}

function EmptyShowcase({ canFound, onNewProject }: { canFound: boolean; onNewProject: () => void }): ReactElement {
  const { t } = useI18n();
  return (
    <div className="flex flex-col items-center gap-3 rounded-2xl border-2 border-dashed border-gold/60 bg-vellum/50 px-6 py-10 text-center">
      <GuildAssetIcon name="build" size={44} />
      <p className="pcr-display text-[16px] text-ink">{t("showcase.empty.title")}</p>
      <p className="max-w-sm text-[12.5px] leading-snug text-ink-muted">{t("showcase.empty.body")}</p>
      <GuildButton size="sm" variant="mint" leadingIcon={<Plus />} disabled={!canFound} onClick={onNewProject}>
        {t("showcase.newProject")}
      </GuildButton>
      {canFound ? null : <p className="text-[11.5px] text-ink-muted">{t("showcase.newProject.unavailable")}</p>}
    </div>
  );
}

interface ProjectShowcaseModalProps {
  navigator: ProjectShowcaseNavigator;
}

export default function ProjectShowcaseModal({ navigator }: ProjectShowcaseModalProps): ReactElement {
  const { t } = useI18n();
  const idBase = useId();
  const open = useUiStore((state) => state.projectShowcaseOpen);
  const requestedId = useUiStore((state) => state.projectShowcasePodId);
  const closeProjectShowcase = useUiStore((state) => state.closeProjectShowcase);
  const openProjectShowcase = useUiStore((state) => state.openProjectShowcase);
  const projects = useGuildStore((state) => state.snapshot?.projects);
  const canEditLayout = useGuildStore((state) => state.capabilities.buildEdit && state.capabilities.podCreation);
  const canFound = canEditLayout && navigator.canBuild;
  // Hold the last selection while closing so the exit animation never swaps to another project.
  const [shownId, setShownId] = useState<ProjectId | null>(requestedId);
  if (open && shownId !== requestedId) setShownId(requestedId);
  const pods = useMemo(() => [...(projects ?? [])].sort(showcaseOrder), [projects]);
  const pod = pods.find((candidate) => candidate.id === shownId) ?? pods[0] ?? null;
  const startNewProject = (): void => leaveShowcase(beginProjectCarpetPlacement);

  return (
    <GuildModal
      open={open}
      onClose={closeProjectShowcase}
      size="xl"
      title={t("hud.projects")}
      emblem={<GuildAssetIcon name="shield" size={30} />}
      bodyClassName="flex flex-col gap-4"
    >
      <ProjectSelectorStrip
        pods={pods}
        selectedId={pod?.id ?? null}
        idBase={idBase}
        onSelect={openProjectShowcase}
        canFound={canFound}
        onNewProject={startNewProject}
      />
      {pod ? (
        <GuildTabPanel idBase={idBase} tabId={pod.id} active className="rounded-2xl outline-none focus-visible:ring-[3px] focus-visible:ring-sky/40">
          <ProjectShowcaseBody pod={pod} navigator={navigator} />
        </GuildTabPanel>
      ) : (
        <EmptyShowcase canFound={canFound} onNewProject={startNewProject} />
      )}
    </GuildModal>
  );
}

