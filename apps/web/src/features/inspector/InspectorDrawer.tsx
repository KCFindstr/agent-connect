/**
 * Character / Subagent Inspector: resizable non-modal slide-over (the campus stays interactive and
 * auto-pans via `uiStore.inspectorWidthPx`). A compact 1-row chrome (identity, live state, quick
 * controls) sits in the drawer header; below it, the active tab owns the full body height. Pending
 * approvals and questions live inline in Chat, whose tab carries their count.
 */
import type { ReactElement } from "react";
import { Suspense, lazy, useId } from "react";

import { useI18n } from "../../i18n";
import type { InspectorTab } from "../../stores";
import { useRuntime, useSeat, useSeatApprovals, useSubagent, useUiStore } from "../../stores";
import type { GuildTabItem } from "../../ui";
import { CharacterPortraitFrame, GuildDrawer, GuildTabPanel, GuildTabs } from "../../ui";
import { ArtifactsTab } from "./ArtifactsTab";
import { InspectorChromeTitle, InspectorQuickActions } from "./InspectorChrome";
import { ProfileTab } from "./ProfileTab";
import { QuestChatTab, QuestComposer } from "./QuestChatTab";
import { RewardTab } from "./RewardTab";
import { SubagentsTab } from "./SubagentsTab";

const TerminalTab = lazy(() => import("./TerminalTab"));

const MIN_WIDTH = 360;
const MAX_WIDTH = 820;

export function InspectorDrawer(): ReactElement | null {
  const { t } = useI18n();
  const idBase = useId();
  const open = useUiStore((state) => state.inspectorOpen);
  const seatId = useUiStore((state) => state.selectedSeatId);
  const childId = useUiStore((state) => state.selectedChildId);
  const tab = useUiStore((state) => state.inspectorTab);
  const width = useUiStore((state) => state.inspectorWidthPx);
  const closeInspector = useUiStore((state) => state.closeInspector);
  const setInspectorTab = useUiStore((state) => state.setInspectorTab);
  const setInspectorWidth = useUiStore((state) => state.setInspectorWidth);
  const seat = useSeat(seatId);
  const runtime = useRuntime(seatId);
  const child = useSubagent(seatId, childId);
  const approvals = useSeatApprovals(seatId, child ? child.childId : null);

  const tabs: GuildTabItem<InspectorTab>[] = [
    { id: "profile", label: t("inspector.tab.profile") },
    { id: "chat", label: t("inspector.tab.chat"), badge: approvals.length },
    { id: "subagents", label: t("inspector.tab.subagents"), badge: runtime?.subagents.length ?? 0, disabled: Boolean(child) },
    { id: "artifacts", label: t("inspector.tab.artifacts") },
    { id: "terminal", label: t("inspector.tab.terminal"), disabled: Boolean(child) },
    { id: "reward", label: t("inspector.tab.reward"), disabled: Boolean(child) },
  ];
  const activeTab = tabs.find((item) => item.id === tab && !item.disabled)?.id ?? "chat";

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
      footer={seat && activeTab === "chat" ? <QuestComposer seat={seat} child={child} /> : undefined}
      scrollBody={false}
      flushBody
      bodyClassName="flex flex-col"
    >
      {seat ? (
        <>
          <GuildTabs
            idBase={idBase}
            items={tabs}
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
            <GuildTabPanel idBase={idBase} tabId="chat" active={activeTab === "chat"}>
              <QuestChatTab seat={seat} child={child} />
            </GuildTabPanel>
            <GuildTabPanel idBase={idBase} tabId="subagents" active={activeTab === "subagents"}>
              <SubagentsTab seat={seat} runtime={runtime} selectedChildId={childId} />
            </GuildTabPanel>
            <GuildTabPanel idBase={idBase} tabId="artifacts" active={activeTab === "artifacts"}>
              <ArtifactsTab seat={seat} />
            </GuildTabPanel>
            <GuildTabPanel idBase={idBase} tabId="terminal" active={activeTab === "terminal"}>
              <Suspense fallback={<p className="text-[13px] text-ink-muted">{t("common.loading")}</p>}>
                <TerminalTab seat={seat} />
              </Suspense>
            </GuildTabPanel>
            <GuildTabPanel idBase={idBase} tabId="reward" active={activeTab === "reward"}>
              <RewardTab seat={seat} />
            </GuildTabPanel>
          </div>
        </>
      ) : (
        <p className="p-3 text-[13px] text-ink-muted">{t("inspector.noSelection")}</p>
      )}
    </GuildDrawer>
  );
}
