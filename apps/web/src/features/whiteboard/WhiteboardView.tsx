/**
 * Guild Whiteboard body shared by the full-screen modal (Pocket Companion) and the Guild Workbench pane:
 * pod tabs, live collaboration-mode chip, a missing-board tip for multi-seat pods, and three panes
 * (Comms · Quests · Artifacts), side by side (`columns`) or behind ribbon tabs (`tabs`).
 */
import type { ProjectId, ProjectPod } from "@acr/shared-types";
import { Hammer, MessagesSquare, Pin, ScrollText, TriangleAlert, Users } from "lucide-react";
import type { ReactElement, ReactNode } from "react";
import { useEffect, useId, useMemo } from "react";

import { useI18n } from "../../i18n";
import type { WhiteboardSnapshot } from "../../services";
import { seatsInPod, useGuildStore, useUiStore } from "../../stores";
import type { GuildTabItem } from "../../ui";
import { CollaborationModeChip, GuildBadge, GuildButton, GuildPanel, GuildTabs, PodShapeGlyph, cx, tabDomId, tabPanelDomId } from "../../ui";
import { CommsFeedPane } from "./CommsFeedPane";
import { PinnedArtifactsPane } from "./PinnedArtifactsPane";
import { QuestChecklistPane } from "./QuestChecklistPane";
import { type WhiteboardPaneTab, useWhiteboardDraftStore } from "./whiteboardDrafts";

type Pane = WhiteboardPaneTab;

const PANE_ICON: Readonly<Record<Pane, ReactNode>> = {
  comms: <MessagesSquare size={14} />,
  quests: <ScrollText size={14} />,
  artifacts: <Pin size={14} />,
};

function latestSeq(board: WhiteboardSnapshot | undefined): number {
  return [...(board?.guildPosts ?? []), ...(board?.nativeProjectionPosts ?? [])].reduce((max, post) => Math.max(max, post.seq), 0);
}

function PaneContent({ pane, pod, board }: { pane: Pane; pod: ProjectPod; board: WhiteboardSnapshot | undefined }): ReactElement {
  if (pane === "comms") return <CommsFeedPane pod={pod} board={board} />;
  if (pane === "quests") return <QuestChecklistPane pod={pod} board={board} />;
  return <PinnedArtifactsPane board={board} />;
}

function MissingBoardTip({ onPlace }: { onPlace: (() => void) | null }): ReactElement {
  const { t } = useI18n();
  return (
    <div role="note" className="flex flex-wrap items-center gap-2 rounded-2xl border-2 border-amber/70 bg-amber/12 px-3 py-2">
      <TriangleAlert size={16} aria-hidden="true" className="flex-none text-amber-deep" />
      <p className="min-w-0 flex-1 text-[12.5px] leading-snug text-ink">{t("whiteboard.noBoardWarning")}</p>
      {onPlace ? (
        <GuildButton size="xs" variant="gold" leadingIcon={<Hammer />} onClick={onPlace}>
          {t("whiteboard.placeBoard")}
        </GuildButton>
      ) : null}
    </div>
  );
}

/** The active (non-archived) pod a whiteboard shows, or `null` when `podId` matches none. */
export function useWhiteboardPod(podId: ProjectId | null): ProjectPod | null {
  const snapshot = useGuildStore((state) => state.snapshot);
  return useMemo(() => (snapshot?.projects ?? []).find((pod) => pod.orphanedAt === null && pod.id === podId) ?? null, [snapshot, podId]);
}

export interface WhiteboardViewProps {
  podId: ProjectId | null;
  layout: "columns" | "tabs";
  onSelectPod: (projectId: ProjectId) => void;
  /** Called to place a missing physical board; the host decides how to leave its own surface first. */
  onPlaceBoard: () => void;
}

export function WhiteboardView({ podId, layout, onSelectPod, onPlaceBoard }: WhiteboardViewProps): ReactElement {
  const { t } = useI18n();
  const idBase = useId();
  const markWhiteboardSeen = useUiStore((state) => state.markWhiteboardSeen);
  const snapshot = useGuildStore((state) => state.snapshot);
  const boards = useGuildStore((state) => state.whiteboardsByProject);
  const refreshWhiteboard = useGuildStore((state) => state.refreshWhiteboard);
  const canBuild = useGuildStore((state) => state.capabilities.buildEdit);
  const pane = useWhiteboardDraftStore((state) => (podId ? (state.paneByPod[podId] ?? "comms") : "comms"));
  const setStoredPane = useWhiteboardDraftStore((state) => state.setPane);
  const setPane = (next: Pane): void => {
    if (podId) setStoredPane(podId, next);
  };
  const pods = useMemo(() => (snapshot?.projects ?? []).filter((candidate) => candidate.orphanedAt === null), [snapshot]);
  const pod = pods.find((candidate) => candidate.id === podId) ?? null;
  const board = podId ? boards[podId] : undefined;
  const seatCount = pod ? seatsInPod(snapshot, pod.id).length : 0;
  // A scoped (Companion) snapshot carries no spatial objects: the board's own flag is authoritative there.
  const scopedObjects = !snapshot || snapshot.objects.length === 0;
  const placedBoard = pod ? (snapshot?.objects.some((object) => object.kind === "guild_whiteboard" && object.projectId === pod.id) ?? false) : true;
  const hasBoard = !pod || (scopedObjects ? (board?.hasPhysicalWhiteboard ?? false) : placedBoard || board?.hasPhysicalWhiteboard === true);
  const seq = latestSeq(board);

  useEffect(() => {
    if (podId) void refreshWhiteboard(podId);
  }, [podId, refreshWhiteboard]);

  useEffect(() => {
    if (podId && seq > 0) markWhiteboardSeen(podId, seq);
  }, [podId, seq, markWhiteboardSeen]);

  const paneItems: GuildTabItem<Pane>[] = [
    { id: "comms", label: t("whiteboard.pane.comms"), icon: PANE_ICON.comms, badge: (board?.guildPosts.length ?? 0) + (board?.nativeProjectionPosts.length ?? 0) },
    { id: "quests", label: t("whiteboard.pane.quests"), icon: PANE_ICON.quests, badge: board?.tasks.filter((task) => task.status !== "done" && task.status !== "archived").length ?? 0 },
    { id: "artifacts", label: t("whiteboard.pane.artifacts"), icon: PANE_ICON.artifacts, badge: board?.artifacts.length ?? 0 },
  ];
  const podItems: GuildTabItem<string>[] = pods.map((candidate) => ({ id: candidate.id, label: <PodShapeGlyph pod={candidate} size={16} showName /> }));

  if (!pod) return <p className="py-10 text-center text-[13px] text-ink-muted">{t("campus.noPods")}</p>;

  return (
    <div className="flex min-h-0 flex-1 flex-col gap-3">
      <div className="flex flex-none flex-wrap items-center gap-2">
        {pods.length > 1 ? (
          <GuildTabs items={podItems} value={pod.id} onChange={onSelectPod} aria-label={t("whiteboard.pods")} className="pcr-no-scrollbar min-w-0 overflow-x-auto" />
        ) : (
          <PodShapeGlyph pod={pod} size={20} showName />
        )}
        <span className="ms-auto flex items-center gap-1.5">
          <CollaborationModeChip mode={pod.collaborationMode} size="sm" />
          <GuildBadge size="sm" tone="mint" variant="outline" icon={<Users size={12} strokeWidth={2.6} />}>
            {t("campus.podSeats", { count: seatCount })}
          </GuildBadge>
        </span>
      </div>
      {seatCount > 1 && !hasBoard ? <MissingBoardTip onPlace={canBuild ? onPlaceBoard : null} /> : null}
      {layout === "tabs" ? (
        <GuildTabs idBase={idBase} items={paneItems} value={pane} onChange={setPane} variant="ribbon" block wrap dense aria-label={t("whiteboard.panes")} />
      ) : null}
      <div className={cx("min-h-0 flex-1", layout === "columns" ? "grid grid-cols-3 gap-3" : "flex flex-col")}>
        {paneItems.map((item) => {
          const content = <PaneContent pane={item.id} pod={pod} board={board} />;
          if (layout === "tabs") {
            return (
              <div
                key={item.id}
                role="tabpanel"
                id={tabPanelDomId(idBase, item.id)}
                aria-labelledby={tabDomId(idBase, item.id)}
                hidden={item.id !== pane}
                tabIndex={0}
                className={cx("flex min-h-0 min-w-0 flex-1 flex-col", item.id !== pane && "hidden")}
              >
                {content}
              </div>
            );
          }
          return (
            <GuildPanel
              key={item.id}
              variant="vellum"
              padding="sm"
              flourishes={false}
              title={item.label}
              headerIcon={PANE_ICON[item.id]}
              headingLevel={3}
              className="min-h-0"
              bodyClassName="flex min-h-0 flex-1 flex-col"
            >
              {content}
            </GuildPanel>
          );
        })}
      </div>
    </div>
  );
}
