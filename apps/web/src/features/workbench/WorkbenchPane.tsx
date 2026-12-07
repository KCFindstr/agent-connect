/**
 * Content router for one workbench tab. Only the active tab of each visible column is ever mounted, so a
 * hidden chat, whiteboard, or artifact preview costs nothing; each pane reuses the feature view that the
 * single-purpose drawers used to own.
 */
import type { ProjectId, SeatId } from "@acr/shared-types";
import { FileText } from "lucide-react";
import type { ReactElement } from "react";
import { createContext, memo, useContext, useEffect, useMemo } from "react";

import { useI18n } from "../../i18n";
import { useGuildStore, useRuntime, useSeat, useSubagent, useUiStore } from "../../stores";
import { CharacterPortraitFrame } from "../../ui";
import { ActivityFeed } from "../activity";
import { ArtifactsTab } from "../inspector/ArtifactsTab";
import { InspectorChromeTitle, InspectorQuickActions } from "../inspector/InspectorChrome";
import { ProfileTab } from "../inspector/ProfileTab";
import { QuestChatTab, QuestComposer } from "../inspector/QuestChatTab";
import { RewardTab } from "../inspector/RewardTab";
import { SubagentsTab } from "../inspector/SubagentsTab";
import { ProjectTalkPane } from "../project-talk/ProjectTalkPane";
import { ArtifactCard, ArtifactList } from "../shared/ArtifactCard";
import { WhiteboardView } from "../whiteboard/WhiteboardView";
import { WorkbenchPaneLayout } from "./WorkbenchPaneLayout";
import type { WorkbenchTab } from "./workbenchTypes";

/** Campus-side actions the shell lends to panes (camera moves live outside the workbench). */
export interface WorkbenchHostActions {
  onFocusSeat?: (seatId: SeatId) => void;
  onFocusProject?: (projectId: ProjectId) => void;
}

export const WorkbenchHostContext = createContext<WorkbenchHostActions>({});

/** At or above this pane width the whiteboard lays its three panes side by side. */
export const WHITEBOARD_COLUMNS_MIN_PX = 880;

function Unavailable(): ReactElement {
  const { t } = useI18n();
  return <p role="status" className="p-4 text-center text-[13px] text-ink-muted">{t("workbench.pane.unavailable")}</p>;
}

function SeatScopedPane({ tab }: { tab: WorkbenchTab }): ReactElement {
  const seatId = tab.seatId ?? null;
  const seat = useSeat(seatId);
  const runtime = useRuntime(seatId);
  const childId = tab.childId ?? null;
  const child = useSubagent(seatId, childId);
  const selectedChildId = useUiStore((state) => (state.selectedSeatId === seatId ? state.selectedChildId : null));
  if (!seat) return <Unavailable />;

  const header = (
    <>
      <CharacterPortraitFrame
        family={seat.canonicalModelFamily}
        name={child ? child.nickname : seat.displayName}
        seatRole={child ? "worker" : seat.seatRole}
        size={28}
        showCrown={false}
        framed={false}
      />
      <div className="min-w-0 flex-1 text-[14px] font-extrabold text-ink">
        <InspectorChromeTitle seat={seat} runtime={runtime} child={child} />
      </div>
      <InspectorQuickActions seat={seat} runtime={runtime} child={child} />
    </>
  );

  switch (tab.kind) {
    case "seat_chat":
      return (
        <WorkbenchPaneLayout header={header} footer={<QuestComposer seat={seat} child={child} />}>
          <QuestChatTab seat={seat} child={child} />
        </WorkbenchPaneLayout>
      );
    case "seat_profile":
      return (
        <WorkbenchPaneLayout header={header}>
          <ProfileTab seat={seat} runtime={runtime} child={child} />
        </WorkbenchPaneLayout>
      );
    case "subagents":
      return (
        <WorkbenchPaneLayout header={header}>
          <SubagentsTab seat={seat} runtime={runtime} selectedChildId={selectedChildId} />
        </WorkbenchPaneLayout>
      );
    case "changes":
      return (
        <WorkbenchPaneLayout header={header}>
          <ArtifactsTab seat={seat} />
        </WorkbenchPaneLayout>
      );
    case "seat_reward":
      return (
        <WorkbenchPaneLayout header={header}>
          <RewardTab seat={seat} />
        </WorkbenchPaneLayout>
      );
    default:
      return <Unavailable />;
  }
}

function WhiteboardPane({ projectId, wide }: { projectId: ProjectId; wide: boolean }): ReactElement {
  const layout = wide ? "columns" : "tabs";
  const placeBoard = (): void => {
    const ui = useUiStore.getState();
    ui.setBuildMode(true);
    ui.setBuildDraft({ assetId: "whiteboard", stationKind: "guild_whiteboard", rot: 0, movingObjectId: null });
  };
  return (
    <WorkbenchPaneLayout scroll={false}>
      <WhiteboardView
        podId={projectId}
        layout={layout}
        onSelectPod={(next) => useUiStore.getState().openWorkbenchTab({ kind: "whiteboard", projectId: next, title: next }, { preview: false })}
        onPlaceBoard={placeBoard}
      />
    </WorkbenchPaneLayout>
  );
}

function ArtifactPane({ tab }: { tab: WorkbenchTab }): ReactElement {
  const { t } = useI18n();
  const projectId = tab.projectId ?? null;
  const boards = useGuildStore((state) => state.whiteboardsByProject);
  const refreshWhiteboard = useGuildStore((state) => state.refreshWhiteboard);
  const board = projectId ? boards[projectId] : undefined;
  const loaded = board !== undefined;
  const artifacts = useMemo(
    () => (projectId ? (board?.artifacts ?? []) : Object.values(boards).flatMap((candidate) => candidate.artifacts)),
    [projectId, board, boards],
  );
  const artifact = tab.artifactId === undefined ? null : (artifacts.find((candidate) => candidate.artifactId === tab.artifactId) ?? null);
  const pinnedBy = useSeat(artifact?.pinnedBySeatId ?? null);

  useEffect(() => {
    if (projectId && !loaded) void refreshWhiteboard(projectId);
  }, [projectId, loaded, refreshWhiteboard]);

  if (tab.artifactId !== undefined) {
    if (!artifact) return <p role="status" className="p-4 text-center text-[13px] text-ink-muted">{loaded ? t("workbench.pane.unavailable") : t("common.loading")}</p>;
    return (
      <WorkbenchPaneLayout>
        <ul className="flex flex-col gap-2">
          <ArtifactCard artifact={artifact} pinnedBy={pinnedBy} defaultPreviewOpen />
        </ul>
      </WorkbenchPaneLayout>
    );
  }
  return (
    <WorkbenchPaneLayout>
      <ArtifactList artifacts={artifacts} ariaLabel={t("artifacts.pinned")} emptyMessage={t("artifacts.empty")} />
    </WorkbenchPaneLayout>
  );
}

function FilePane({ tab }: { tab: WorkbenchTab }): ReactElement {
  const { t } = useI18n();
  return (
    <WorkbenchPaneLayout>
      <div className="flex min-w-0 items-start gap-2 rounded-2xl border-2 border-gold/60 bg-parchment-elevated p-3">
        <FileText size={16} aria-hidden="true" className="mt-0.5 flex-none text-oak" />
        <div className="min-w-0 flex-1">
          <p className="break-all font-mono text-[13px] font-bold text-ink">{tab.relPath ?? tab.title}</p>
          {tab.focusLine === undefined ? null : <p className="text-[12px] text-ink-muted">{t("workbench.pane.fileLine", { line: tab.focusLine })}</p>}
        </div>
      </div>
    </WorkbenchPaneLayout>
  );
}

function ActivityPane(): ReactElement {
  const { onFocusSeat, onFocusProject } = useContext(WorkbenchHostContext);
  // This pane exists only while its tab is active, so the feed hydrates and ticks only while visible.
  return (
    <WorkbenchPaneLayout bodyClassName="flex flex-col gap-3">
      <ActivityFeed active onFocusSeat={onFocusSeat} onFocusProject={onFocusProject} />
    </WorkbenchPaneLayout>
  );
}

export interface WorkbenchPaneProps {
  tab: WorkbenchTab;
  /** The hosting column is wide enough for the roomier whiteboard layout. */
  wide: boolean;
}

export const WorkbenchPane = memo(function WorkbenchPane({ tab, wide }: WorkbenchPaneProps): ReactElement {
  switch (tab.kind) {
    case "seat_chat":
    case "seat_profile":
    case "subagents":
    case "changes":
    case "seat_reward":
      return <SeatScopedPane tab={tab} />;
    case "project_talk":
      return tab.projectId ? <ProjectTalkPane projectId={tab.projectId} /> : <Unavailable />;
    case "whiteboard":
      return tab.projectId ? <WhiteboardPane projectId={tab.projectId} wide={wide} /> : <Unavailable />;
    case "artifact":
      return <ArtifactPane tab={tab} />;
    case "file":
      return <FilePane tab={tab} />;
    case "activity":
      return <ActivityPane />;
  }
});
