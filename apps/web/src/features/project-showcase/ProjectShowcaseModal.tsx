/**
 * Project Settings: a project switcher over six ribbon tabs matching Settings (Overview, Workspace & Git,
 * Permissions & Guardrails, Collaboration & Automation, Models & Harnesses, Danger Zone). Mounted lazily by
 * the app's modal layer on both the campus and the Pocket Companion; every hand-off closes it first.
 */
import type { ProjectId, ProjectPod } from "@acr/shared-types";
import { Archive, Cpu, GitBranch, Handshake, LayoutDashboard, Plus, ShieldCheck, TriangleAlert } from "lucide-react";
import type { LucideIcon } from "lucide-react";
import type { ReactElement } from "react";
import { useId, useMemo, useState } from "react";

import type { TranslationKey } from "../../i18n";
import { useI18n } from "../../i18n";
import { useGuildStore, useUiStore } from "../../stores";
import type { GuildTabItem } from "../../ui";
import { GuildAssetIcon, GuildButton, GuildModal, GuildTabPanel, GuildTabs } from "../../ui";
import { beginProjectCarpetPlacement } from "../build-mode";
import { ProjectAgentTurnsSection } from "../chains";
import { ProjectAutomationBar, ProjectQuickLinks } from "./ProjectActionBar";
import { ProjectApprovalSection } from "./ProjectApprovalSection";
import { ProjectCollaborationModeSection, ProjectCoordinatorSection } from "./ProjectCollaborationSection";
import { ProjectDangerZone } from "./ProjectDangerZone";
import { ProjectGitSection } from "./ProjectGitSection";
import { identityDraftKey } from "./projectDrafts";
import { ProjectIdentityEditorProvider, ProjectIdentityFields, ProjectRepositoryFields } from "./ProjectIdentityEditor";
import { ProjectModelsSection } from "./ProjectModelsSection";
import {
  ProjectAutomationSettingsSection,
  ProjectCustomInstructionsSection,
  ProjectWorktreePolicySection,
  automationKey,
  customInstructionsKey,
  worktreePolicyKey,
} from "./ProjectPolicySections";
import { useProjectMetrics } from "./projectMetrics";
import { ProjectRosterSection } from "./ProjectRosterSection";
import { ProjectSelectorStrip } from "./ProjectSelectorStrip";
import { ProjectShowcaseHero } from "./ProjectShowcaseHero";
import { ProjectTrustSection } from "./ProjectTrustSection";
import { ProjectUsageSection } from "./ProjectUsageSection";
import { ProjectWorktreesSection } from "./ProjectWorktreesSection";
import type { ProjectShowcaseNavigator } from "./types";

type ProjectSettingsTab = "overview" | "workspaceGit" | "permissionsGuardrails" | "collaborationAutomation" | "modelsHarnesses" | "dangerZone";

interface TabMeta {
  label: TranslationKey;
  description: TranslationKey;
  icon: LucideIcon;
}

const TAB_ORDER: readonly ProjectSettingsTab[] = ["overview", "workspaceGit", "permissionsGuardrails", "collaborationAutomation", "modelsHarnesses", "dangerZone"];

const TAB_META: Readonly<Record<ProjectSettingsTab, TabMeta>> = {
  overview: { label: "projectSettings.tab.overview", description: "projectSettings.overview.description", icon: LayoutDashboard },
  workspaceGit: { label: "projectSettings.tab.workspaceGit", description: "projectSettings.workspaceGit.description", icon: GitBranch },
  permissionsGuardrails: { label: "projectSettings.tab.permissionsGuardrails", description: "projectSettings.permissionsGuardrails.description", icon: ShieldCheck },
  collaborationAutomation: { label: "projectSettings.tab.collaborationAutomation", description: "projectSettings.collaborationAutomation.description", icon: Handshake },
  modelsHarnesses: { label: "projectSettings.tab.modelsHarnesses", description: "projectSettings.modelsHarnesses.description", icon: Cpu },
  dangerZone: { label: "projectSettings.tab.dangerZone", description: "projectSettings.dangerZone.description", icon: TriangleAlert },
};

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

/** Distinct React sibling keys for keyed sections inside `ProjectSettingsBody`. */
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

function ProjectSettingsBody({ pod, tab, navigator }: { pod: ProjectPod; tab: ProjectSettingsTab; navigator: ProjectShowcaseNavigator }): ReactElement | null {
  const { t } = useI18n();
  const metrics = useProjectMetrics(pod);
  if (!metrics) return null;
  const keys = showcaseSectionKeys(pod);
  const openProjectTalk = (): void => leaveShowcase(() => navigator.openProjectTalk(pod.id));
  const openWhiteboard = (): void => leaveShowcase(() => useUiStore.getState().openWhiteboard(pod.id));
  const openStorage = (): void => leaveShowcase(() => useUiStore.getState().setProjectStorageOpen(true));
  const archived = pod.orphanedAt !== null;

  return (
    <div className="flex flex-col gap-4">
      {(!archived || tab !== "dangerZone") && <p className="text-[12.5px] leading-snug text-ink-muted">{t(TAB_META[tab].description)}</p>}
      {archived && tab !== "dangerZone" ? <ArchivedNotice canOpenStorage={navigator.canBuild} /> : null}
      {/* One identity draft spans Overview and Workspace & Git, so a tab switch never drops unsaved edits. */}
      <ProjectIdentityEditorProvider confirmedKey={keys.identity} pod={pod}>
        <div hidden={tab !== "overview"} className="space-y-4">
          <ProjectShowcaseHero pod={pod} metrics={metrics} />
          <ProjectQuickLinks onProjectTalk={openProjectTalk} onWhiteboard={openWhiteboard} />
          <div className="grid items-start gap-4 lg:grid-cols-2">
            <ProjectIdentityFields />
            <ProjectUsageSection metrics={metrics} />
          </div>
          <ProjectCustomInstructionsSection key={customInstructionsKey(pod)} pod={pod} />
        </div>
        <div hidden={tab !== "workspaceGit"}>
          <div className="grid items-start gap-4 lg:grid-cols-2">
            <div className="flex min-w-0 flex-col gap-4">
              <ProjectRepositoryFields />
              <ProjectGitSection pod={pod} metrics={metrics} />
            </div>
            <div className="flex min-w-0 flex-col gap-4">
              <ProjectWorktreePolicySection key={worktreePolicyKey(pod)} pod={pod} />
              {tab === "workspaceGit" ? <ProjectWorktreesSection pod={pod} /> : null}
            </div>
          </div>
        </div>
      </ProjectIdentityEditorProvider>
      {tab === "permissionsGuardrails" ? (
        <div className="grid items-start gap-4 lg:grid-cols-2">
          <ProjectTrustSection key={keys.settingsNotice} pod={pod} />
          <ProjectApprovalSection key={keys.approval} pod={pod} />
        </div>
      ) : null}
      <div hidden={tab !== "collaborationAutomation"}>
        <div className="grid items-start gap-4 lg:grid-cols-2">
          <div className="flex min-w-0 flex-col gap-4">
            <ProjectCollaborationModeSection pod={pod} />
            <ProjectCoordinatorSection key={pod.id} pod={pod} />
          </div>
          <div className="flex min-w-0 flex-col gap-4">
            {tab === "collaborationAutomation" ? <ProjectAgentTurnsSection pod={pod} /> : null}
            <ProjectAutomationSettingsSection key={automationKey(pod)} pod={pod} />
            <ProjectAutomationBar
              pod={pod}
              metrics={metrics}
              onProjectTalk={openProjectTalk}
              onWhiteboard={openWhiteboard}
              onActions={() => leaveShowcase(() => useUiStore.getState().openProjectActions(pod.id))}
            />
          </div>
        </div>
      </div>
      <div hidden={tab !== "modelsHarnesses"}>
        <div className="grid items-start gap-4 lg:grid-cols-2">
          <ProjectModelsSection key={keys.models} pod={pod} />
          <ProjectRosterSection pod={pod} onOpenSeat={(seat) => leaveShowcase(() => navigator.openSeat(seat.seatId))} />
        </div>
      </div>
      {tab === "dangerZone" ? <ProjectDangerZone key={pod.id} pod={pod} canBuild={navigator.canBuild} onOpenStorage={openStorage} /> : null}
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
  const tabsId = useId();
  const open = useUiStore((state) => state.projectShowcaseOpen);
  const requestedId = useUiStore((state) => state.projectShowcasePodId);
  const closeProjectShowcase = useUiStore((state) => state.closeProjectShowcase);
  const openProjectShowcase = useUiStore((state) => state.openProjectShowcase);
  const projects = useGuildStore((state) => state.snapshot?.projects);
  const canEditLayout = useGuildStore((state) => state.capabilities.buildEdit && state.capabilities.podCreation);
  const canFound = canEditLayout && navigator.canBuild;
  const [tab, setTab] = useState<ProjectSettingsTab>("overview");
  // Hold the last selection while closing so the exit animation never swaps to another project.
  const [shownId, setShownId] = useState<ProjectId | null>(requestedId);
  if (open && shownId !== requestedId) setShownId(requestedId);
  const pods = useMemo(() => [...(projects ?? [])].sort(showcaseOrder), [projects]);
  const pod = pods.find((candidate) => candidate.id === shownId) ?? pods[0] ?? null;
  const startNewProject = (): void => leaveShowcase(beginProjectCarpetPlacement);
  const settingsChanged = pod?.projectSettings?.state === "changed";
  const tabs: GuildTabItem<ProjectSettingsTab>[] = TAB_ORDER.map((id) => {
    const { label, icon: Icon } = TAB_META[id];
    return { id, label: t(label), icon: <Icon size={14} />, badge: id === "permissionsGuardrails" && settingsChanged ? 1 : null };
  });

  return (
    <GuildModal
      open={open}
      onClose={closeProjectShowcase}
      size="xl"
      fixedHeight
      title={t("hud.projects")}
      emblem={<GuildAssetIcon name="shield" size={30} />}
      tone="sky"
      subHeader={
        <div className="flex flex-col gap-2">
          <ProjectSelectorStrip
            pods={pods}
            selectedId={pod?.id ?? null}
            idBase={idBase}
            onSelect={openProjectShowcase}
            canFound={canFound}
            onNewProject={startNewProject}
          />
          {pod ? (
            <GuildTabs
              idBase={tabsId}
              items={tabs}
              value={tab}
              onChange={setTab}
              variant="ribbon"
              wrap
              dense
              aria-label={t("projectSettings.tabs")}
              className="w-full"
            />
          ) : null}
        </div>
      }
      bodyClassName="flex flex-col gap-4"
    >
      {pod ? (
        <GuildTabPanel idBase={idBase} tabId={pod.id} active className="rounded-2xl outline-none focus-visible:ring-[3px] focus-visible:ring-sky/40">
          <GuildTabPanel idBase={tabsId} tabId={tab} active>
            <ProjectSettingsBody key={pod.id} pod={pod} tab={tab} navigator={navigator} />
          </GuildTabPanel>
        </GuildTabPanel>
      ) : (
        <EmptyShowcase canFound={canFound} onNewProject={startNewProject} />
      )}
    </GuildModal>
  );
}

