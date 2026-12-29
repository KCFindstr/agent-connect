/**
 * Content router for one workbench tab. Only the active tab of each visible column is ever mounted, so a
 * hidden chat, whiteboard, or artifact preview costs nothing; each pane reuses the feature view that the
 * single-purpose drawers used to own.
 */
import type { ProjectId, SeatId } from "@acr/shared-types";
import { RotateCw } from "lucide-react";
import type { ReactElement } from "react";
import { createContext, memo, useContext, useEffect, useMemo, useState } from "react";

import { useI18n } from "../../i18n";
import { useGuildStore, useRuntime, useSeat, useSubagent, useUiStore, type InspectorTab } from "../../stores";
import { INSPECTOR_TAB_KIND } from "../../stores/uiStore";
import { GuildButton } from "../../ui";
import { ActivityFeed } from "../activity";
import { ArtifactsTab } from "../inspector/ArtifactsTab";
import { InspectorChromeTitle, InspectorQuickActions, InspectorQuickJumps } from "../inspector/InspectorChrome";
import { ProfileTab } from "../inspector/ProfileTab";
import { QuestChatTab, QuestComposer } from "../inspector/QuestChatTab";
import { TreatTab } from "../inspector/TreatTab";
import { SubagentsTab } from "../inspector/SubagentsTab";
import { RosterPane } from "../palette/RosterPane";
import { ProjectTalkPane } from "../project-talk/ProjectTalkPane";
import { DevLogPane } from "../dev-log/DevLogPane";
import { ArtifactBrowser } from "../shared/ArtifactBrowser";
import { WhiteboardView } from "../whiteboard/WhiteboardView";
import { ArtifactViewerPane } from "./ArtifactViewerPane";
import { BtwTabPane } from "./BtwTabPane";
import { DiffViewerPane } from "./DiffViewerPane";
import { FileViewerPane } from "./FileViewerPane";
import { ProjectChangesPane } from "./ProjectChangesPane";
import { PromptAttachmentViewerPane } from "./PromptAttachmentViewerPane";
import { WorkbenchPaneLayout } from "./WorkbenchPaneLayout";
import type { WorkbenchTab } from "./workbenchTypes";

/** Campus-side actions the shell lends to panes (camera moves live outside the workbench). */
export interface WorkbenchHostActions {
  onFocusSeat?: (seatId: SeatId) => void;
  /** Pan the campus camera to a seat without opening or switching workbench tabs. */
  onFocusCampusSeat?: (seatId: SeatId) => void;
  onFocusProject?: (projectId: ProjectId) => void;
}

export const WorkbenchHostContext = createContext<WorkbenchHostActions>({});

/** At or above this pane width the whiteboard lays its three panes side by side. */
export const WHITEBOARD_COLUMNS_MIN_PX = 880;

function Unavailable(): ReactElement {
  const { t } = useI18n();
  return <p role="status" className="p-4 text-center text-[13px] text-ink-muted">{t("workbench.pane.unavailable")}</p>;
}

function SeatScopedPane({ groupId, tab }: { groupId: string; tab: WorkbenchTab }): ReactElement {
  const seatId = tab.seatId ?? null;
  const seat = useSeat(seatId);
  const runtime = useRuntime(seatId);
  const childId = tab.childId ?? null;
  const child = useSubagent(seatId, childId);
  const selectedChildId = useUiStore((state) => (state.selectedSeatId === seatId ? state.selectedChildId : null));
  const switchTabKind = useUiStore((state) => state.switchWorkbenchTabKind);
  const pocketHosted = useUiStore((state) => state.pocketHosted);
  if (!seat) return <Unavailable />;

  // The phone's sheet has no tab to switch: there the header opens the section itself.
  const onSelectTab = pocketHosted
    ? undefined
    : (nextTab: InspectorTab): void => switchTabKind(groupId, tab.id, INSPECTOR_TAB_KIND[nextTab], { clearChild: true });

  const header = (
    <div className="@container flex min-w-0 flex-1 items-center gap-1.5">
      <div className="min-w-0 flex-1 text-[14px] font-extrabold text-ink">
        <InspectorChromeTitle seat={seat} runtime={runtime} child={child} onSelectTab={onSelectTab} />
      </div>
      <InspectorQuickJumps seat={seat} runtime={runtime} paneKind={tab.kind} onSelectTab={onSelectTab} />
      <InspectorQuickActions seat={seat} runtime={runtime} child={child} />
    </div>
  );

  switch (tab.kind) {
    case "seat_chat":
      return (
        <WorkbenchPaneLayout header={header} footer={<QuestComposer seat={seat} child={child} />} defaultScroll="bottom">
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
    case "seat_treats":
      return (
        <WorkbenchPaneLayout header={header}>
          <TreatTab seat={seat} />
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
    ui.setBuildDraft({ assetId: "whiteboard", stationKind: "guild_whiteboard", rot: 0, movingObjectId: null, projectId });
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
  const sessionGen = useGuildStore((state) => state.sessionGen);
  const boards = useGuildStore((state) => state.whiteboardsByProject);
  const refreshWhiteboard = useGuildStore((state) => state.refreshWhiteboard);
  const board = projectId ? boards[projectId] : undefined;
  const loaded = board !== undefined;
  const artifacts = useMemo(
    () => (projectId ? (board?.artifacts ?? []) : Object.values(boards).flatMap((candidate) => candidate.artifacts)),
    [projectId, board, boards],
  );
  const artifact = tab.artifactId === undefined ? null : (artifacts.find((candidate) => candidate.artifactId === tab.artifactId) ?? null);
  const [retryTick, setRetryTick] = useState(0);
  const fetchKey = projectId ? `${sessionGen}\0${projectId}\0${tab.artifactId ?? ""}\0${retryTick}` : null;
  const [fetchState, setFetchState] = useState<{ key: string; status: "settled" | "failed" } | null>(null);
  const currentFetch = fetchKey !== null && fetchState?.key === fetchKey ? fetchState.status : null;

  useEffect(() => {
    if (!projectId || fetchKey === null) return undefined;
    const needsInitial = !loaded && currentFetch === null;
    const needsArtifactRefresh = loaded && tab.artifactId !== undefined && !artifact && currentFetch === null;
    if (!needsInitial && !needsArtifactRefresh) return undefined;
    let alive = true;
    void refreshWhiteboard(projectId).then(
      () => {
        if (!alive) return;
        const hasBoardNow = useGuildStore.getState().whiteboardsByProject[projectId] !== undefined;
        setFetchState({ key: fetchKey, status: hasBoardNow ? "settled" : "failed" });
      },
      () => {
        if (alive) setFetchState({ key: fetchKey, status: "failed" });
      },
    );
    return () => {
      alive = false;
    };
  }, [projectId, fetchKey, loaded, tab.artifactId, artifact, currentFetch, refreshWhiteboard]);

  if (tab.artifactId !== undefined) {
    if (!artifact) {
      if (!loaded && currentFetch === "failed") {
        return (
          <div className="flex flex-col items-center gap-2 p-4">
            <p role="status" className="text-center text-[13px] text-rose-deep">{t("workbench.pane.unavailable")}</p>
            <GuildButton size="xs" variant="ghost" leadingIcon={<RotateCw />} onClick={() => setRetryTick((value) => value + 1)}>
              {t("common.retry")}
            </GuildButton>
          </div>
        );
      }
      const waiting = projectId !== null && (!loaded || currentFetch === null);
      return <p role="status" className="p-4 text-center text-[13px] text-ink-muted">{waiting ? t("common.loading") : t("workbench.pane.unavailable")}</p>;
    }
    return <ArtifactViewerPane key={artifact.artifactId} artifact={artifact} />;
  }
  return (
    <WorkbenchPaneLayout>
      <ArtifactBrowser artifacts={artifacts} />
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

function RosterPaneHost(): ReactElement {
  const { onFocusCampusSeat } = useContext(WorkbenchHostContext);
  return <RosterPane onFocusSeat={onFocusCampusSeat} />;
}

export interface WorkbenchPaneProps {
  groupId: string;
  tab: WorkbenchTab;
  /** The hosting column is wide enough for the roomier whiteboard layout. */
  wide: boolean;
}

export const WorkbenchPane = memo(function WorkbenchPane({ groupId, tab, wide }: WorkbenchPaneProps): ReactElement {
  switch (tab.kind) {
    case "seat_chat":
    case "seat_profile":
    case "subagents":
    case "changes":
    case "seat_treats":
      return <SeatScopedPane groupId={groupId} tab={tab} />;
    case "project_talk":
      return tab.projectId ? <ProjectTalkPane projectId={tab.projectId} /> : <Unavailable />;
    case "project_changes":
      return tab.projectId ? <ProjectChangesPane projectId={tab.projectId} /> : <Unavailable />;
    case "whiteboard":
      return tab.projectId ? <WhiteboardPane projectId={tab.projectId} wide={wide} /> : <Unavailable />;
    case "artifact":
      return <ArtifactPane tab={tab} />;
    case "attachment":
      return <PromptAttachmentViewerPane key={tab.attachmentId ?? tab.id} tab={tab} />;
    case "file":
      return <FileViewerPane tab={tab} />;
    case "diff":
      return <DiffViewerPane key={tab.id} tab={tab} />;
    case "activity":
      return <ActivityPane />;
    case "roster":
      return <RosterPaneHost />;
    case "dev_log":
      return <DevLogPane />;
    case "btw":
      return <BtwTabPane key={tab.seatId ?? tab.id} groupId={groupId} tab={tab} />;
  }
});
