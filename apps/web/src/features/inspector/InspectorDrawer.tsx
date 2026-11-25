/**
 * Character / Subagent Inspector: resizable non-modal slide-over (the campus stays interactive and
 * auto-pans via `uiStore.inspectorWidthPx`), identity + 5-axis diagnostics header, and six tabs.
 */
import type { ReactElement } from "react";
import { Suspense, lazy, useId } from "react";

import { useI18n } from "../../i18n";
import type { InspectorTab } from "../../stores";
import { usePod, useRuntime, useSeat, useSeatApprovals, useSubagent, useUiStore } from "../../stores";
import type { GuildTabItem } from "../../ui";
import { CharacterPortraitFrame, GuildDrawer, GuildTabPanel, GuildTabs } from "../../ui";
import { ApprovalsTab } from "./ApprovalsTab";
import { ArtifactsTab } from "./ArtifactsTab";
import { InspectorHeader } from "./InspectorHeader";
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
  const pod = usePod(seat?.projectId ?? null);
  const approvals = useSeatApprovals(seatId, child ? child.childId : null);

  const tabs: GuildTabItem<InspectorTab>[] = [
    { id: "chat", label: t("inspector.tab.chat") },
    { id: "approvals", label: t("inspector.tab.approvals"), badge: approvals.length },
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
      title={seat ? (child ? child.nickname : seat.displayName) : t("inspector.title")}
      subtitle={seat ? (child ? t("inspector.childOf", { name: seat.displayName }) : (pod?.name ?? "")) : undefined}
      icon={seat ? <CharacterPortraitFrame family={seat.canonicalModelFamily} name={seat.displayName} seatRole={seat.seatRole} size={34} showCrown={false} /> : undefined}
      footer={seat && activeTab === "chat" ? <QuestComposer seat={seat} child={child} /> : undefined}
      scrollBody={false}
      bodyClassName="flex flex-col gap-2.5 p-3.5"
    >
      {seat ? (
        <>
          <div className="pcr-scroll flex-none max-h-[50%] overflow-y-auto pe-0.5">
            <InspectorHeader seat={seat} runtime={runtime} child={child} />
          </div>
          <GuildTabs
            idBase={idBase}
            items={tabs}
            value={activeTab}
            onChange={setInspectorTab}
            variant="ribbon"
            wrap
            aria-label={t("inspector.tabs")}
            className="flex-none"
          />
          <div className="pcr-scroll min-h-0 flex-1 overflow-y-auto pe-0.5">
            <GuildTabPanel idBase={idBase} tabId="chat" active={activeTab === "chat"}>
              <QuestChatTab seat={seat} child={child} />
            </GuildTabPanel>
            <GuildTabPanel idBase={idBase} tabId="approvals" active={activeTab === "approvals"}>
              <ApprovalsTab seat={seat} runtime={runtime} childId={child ? child.childId : null} />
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
        <p className="text-[13px] text-ink-muted">{t("inspector.noSelection")}</p>
      )}
    </GuildDrawer>
  );
}
