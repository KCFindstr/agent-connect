/**
 * Character / Subagent Inspector: resizable non-modal slide-over (the campus stays interactive and
 * auto-pans via `uiStore.inspectorWidthPx`). A compact 1-row chrome (identity, live state, quick
 * controls) sits in the drawer header; below it, the active tab owns the full body height. Pending
 * approvals and questions live inline in Chat, whose tab carries their count. Filling the window, the
 * chat stays on the left and the other tabs open beside it.
 */
import type { ReactElement } from "react";
import { useEffect, useId, useRef, useState } from "react";

import { useViewport } from "../../hooks";
import { useI18n } from "../../i18n";
import type { InspectorTab } from "../../stores";
import { useRuntime, useSeat, useSeatApprovals, useSubagent, useUiStore } from "../../stores";
import type { GuildTabItem } from "../../ui";
import { CharacterPortraitFrame, GuildDrawer, GuildTabPanel, GuildTabs, PanelResizeHandle, cx, useResizableWidth } from "../../ui";
import { ArtifactsTab } from "./ArtifactsTab";
import { InspectorChromeTitle, InspectorQuickActions } from "./InspectorChrome";
import { ProfileTab } from "./ProfileTab";
import { QuestChatTab, QuestComposer } from "./QuestChatTab";
import { RewardTab } from "./RewardTab";
import { inspectorSplitBounds } from "./splitLayout";
import { SubagentsTab } from "./SubagentsTab";


const MIN_WIDTH = 360;
const MAX_WIDTH = 1100;

export function InspectorDrawer(): ReactElement | null {
  const { t } = useI18n();
  const idBase = useId();
  const viewport = useViewport();
  const open = useUiStore((state) => state.inspectorOpen);
  const seatId = useUiStore((state) => state.selectedSeatId);
  const childId = useUiStore((state) => state.selectedChildId);
  const tab = useUiStore((state) => state.inspectorTab);
  const width = useUiStore((state) => state.inspectorWidthPx);
  const splitWidth = useUiStore((state) => state.inspectorSplitWidthPx);
  const closeInspector = useUiStore((state) => state.closeInspector);
  const setInspectorTab = useUiStore((state) => state.setInspectorTab);
  const setInspectorWidth = useUiStore((state) => state.setInspectorWidth);
  const setInspectorSplitWidth = useUiStore((state) => state.setInspectorSplitWidth);
  const seat = useSeat(seatId);
  const runtime = useRuntime(seatId);
  const child = useSubagent(seatId, childId);
  const approvals = useSeatApprovals(seatId, child ? child.childId : null);

  const tabs: GuildTabItem<InspectorTab>[] = [
    { id: "profile", label: t("inspector.tab.profile") },
    { id: "chat", label: t("inspector.tab.chat"), badge: approvals.length },
    { id: "subagents", label: t("inspector.tab.subagents"), badge: runtime?.subagents.length ?? 0, disabled: Boolean(child) },
    { id: "artifacts", label: t("inspector.tab.changes") },
    { id: "reward", label: t("inspector.tab.reward"), disabled: Boolean(child) },
  ];
  const [split, setSplit] = useState(false);
  const splitContainerRef = useRef<HTMLDivElement>(null);
  const [measuredSplitWidth, setMeasuredSplitWidth] = useState<number | null>(null);
  useEffect(() => {
    if (!split) {
      setMeasuredSplitWidth(null);
      return;
    }
    const element = splitContainerRef.current;
    if (!element) return;
    const sync = (): void => {
      if (element.clientWidth > 0) setMeasuredSplitWidth(element.clientWidth);
    };
    sync();
    if (typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(sync);
    observer.observe(element);
    return () => observer.disconnect();
  }, [split]);
  const splitBounds = inspectorSplitBounds(measuredSplitWidth ?? viewport.width);
  const { width: splitPaneWidth, dragging: splitDragging, handleProps: splitHandleProps } = useResizableWidth({
    initial: splitWidth,
    min: splitBounds.min,
    max: splitBounds.max,
    onCommit: setInspectorSplitWidth,
  });
  const shownTabs = split ? tabs.filter(({ id }) => id !== "chat") : tabs;
  const activeTab = shownTabs.find((item) => item.id === tab && !item.disabled)?.id ?? (split ? "profile" : "chat");

  return (
    <GuildDrawer
      open={open && seat !== null}
      onClose={closeInspector}
      modal={false}
      resizable
      defaultWidth={width}
      minWidth={MIN_WIDTH}
      maxWidth={MAX_WIDTH}
      onWidthChange={setInspectorWidth}
      onMaximizedChange={setSplit}
      title={seat ? <InspectorChromeTitle seat={seat} runtime={runtime} child={child} /> : t("inspector.title")}
      icon={
        seat ? (
          <CharacterPortraitFrame
            family={seat.canonicalModelFamily}
            name={child ? child.nickname : seat.displayName}
            seatRole={child ? "worker" : seat.seatRole}
            size={32}
            showCrown={false}
            framed={false}
          />
        ) : undefined
      }
      headerActions={seat ? <InspectorQuickActions seat={seat} runtime={runtime} child={child} /> : undefined}
      footer={seat && !split && activeTab === "chat" ? <QuestComposer seat={seat} child={child} /> : undefined}
      scrollBody={false}
      flushBody
      bodyClassName="flex flex-col"
    >
      {seat ? (
        <div ref={splitContainerRef} className={split ? "flex min-h-0 flex-1" : "flex min-h-0 flex-1 flex-col"}>
          {split ? (
            <section
              aria-label={t("inspector.tab.chat")}
              className={cx("flex min-h-0 min-w-0 flex-1 flex-col", splitDragging && "pointer-events-none select-none")}
            >
              <div className="pcr-scroll min-h-0 flex-1 overflow-y-auto px-4 py-3">
                <div className="mx-auto w-full max-w-[60rem]">
                  <QuestChatTab seat={seat} child={child} />
                </div>
              </div>
              <div className="pcr-modal-footer flex-none">
                <div className="mx-auto w-full max-w-[60rem]">
                  <QuestComposer seat={seat} child={child} />
                </div>
              </div>
            </section>
          ) : null}
          {split ? (
            <PanelResizeHandle
              variant="divider"
              label={t("common.resizePanel")}
              value={splitPaneWidth}
              min={splitBounds.min}
              max={splitBounds.max}
              handleProps={splitHandleProps}
            />
          ) : null}
          <div
            style={split ? { width: splitPaneWidth } : undefined}
            className={cx(
              "flex min-h-0 min-w-0 flex-col",
              split ? "flex-none" : "flex-1",
              splitDragging && "pointer-events-none select-none",
            )}
          >
            <GuildTabs
              idBase={idBase}
              items={shownTabs}
              value={activeTab}
              onChange={setInspectorTab}
              variant="ribbon"
              wrap
              dense
              aria-label={t("inspector.tabs")}
              className="w-full flex-none pt-1.5"
            />
            <div className="pcr-scroll min-h-0 flex-1 overflow-y-auto px-3 py-2.5">
              <GuildTabPanel idBase={idBase} tabId="profile" active={activeTab === "profile"}>
                <ProfileTab seat={seat} runtime={runtime} child={child} />
              </GuildTabPanel>
              {split ? null : (
                <GuildTabPanel idBase={idBase} tabId="chat" active={activeTab === "chat"}>
                  <QuestChatTab seat={seat} child={child} />
                </GuildTabPanel>
              )}
              <GuildTabPanel idBase={idBase} tabId="subagents" active={activeTab === "subagents"}>
                <SubagentsTab seat={seat} runtime={runtime} selectedChildId={childId} />
              </GuildTabPanel>
              <GuildTabPanel idBase={idBase} tabId="artifacts" active={activeTab === "artifacts"}>
                <ArtifactsTab seat={seat} />
              </GuildTabPanel>
              <GuildTabPanel idBase={idBase} tabId="reward" active={activeTab === "reward"}>
                <RewardTab seat={seat} />
              </GuildTabPanel>
            </div>
          </div>
        </div>
      ) : (
        <p className="p-3 text-[13px] text-ink-muted">{t("inspector.noSelection")}</p>
      )}
    </GuildDrawer>
  );
}
