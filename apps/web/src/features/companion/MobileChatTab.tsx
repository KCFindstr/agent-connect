/**
 * Pocket chat: a pinned header that names the seat, subagent or Project Talk and switches between them, over
 * the same conversation and composer as the desktop panel. The Approvals tab stays the quick-triage queue.
 * A summary-only transport says so instead of implying the squad has no subagents.
 */
import { ChevronLeft } from "lucide-react";
import type { ReactElement } from "react";
import { useEffect, useMemo } from "react";

import { useI18n } from "../../i18n";
import { liveSeats, useBtwStore, useChatUnreadStore, useGuildStore, useSeat, useSubagent } from "../../stores";
import type { GuildSelectOption } from "../../ui";
import { GuildButton } from "../../ui";
import { BtwChatView } from "../inspector/BtwPanel";
import { QuestChatTab, QuestComposer } from "../inspector/QuestChatTab";
import { ProjectTalkPane } from "../project-talk/ProjectTalkPane";
import { WorkbenchPaneLayout } from "../workbench/WorkbenchPaneLayout";
import { PocketChatHeader } from "./PocketChatHeader";
import type { PocketChatTarget } from "./pocketStore";
import { chatTargetKey, usePocketStore } from "./pocketStore";

function parseTarget(value: string): PocketChatTarget | null {
  const [kind, first, second] = value.split("|");
  if (kind === "seat" && first) return { kind: "seat", seatId: first };
  if (kind === "child" && first && second) return { kind: "child", seatId: first, childId: second };
  if (kind === "pod" && first) return { kind: "pod", projectId: first };
  return null;
}

function encodeTarget(target: PocketChatTarget): string {
  if (target.kind === "seat") return `seat|${target.seatId}`;
  if (target.kind === "child") return `child|${target.seatId}|${target.childId}`;
  return `pod|${target.projectId}`;
}

function SeatChat({ target, header }: { target: Exclude<PocketChatTarget, { kind: "pod" }>; header: ReactElement }): ReactElement | null {
  const { t } = useI18n();
  const childId = target.kind === "child" ? target.childId : null;
  const seat = useSeat(target.seatId);
  const child = useSubagent(target.seatId, childId);
  const summaryOnly = useGuildStore((state) => state.capabilities.runtimeDetail === "summary");
  // A closed side chat gives the place back to the chat.
  const shown = usePocketStore((state) => state.btwId);
  const btwId = useBtwStore((state) => (shown !== null && state.byId[shown]?.seatId === target.seatId ? shown : null));
  if (!seat) return null;
  if (btwId !== null) {
    return (
      <BtwChatView
        key={btwId}
        btwId={btwId}
        seat={seat}
        lead={
          <GuildButton size="xs" variant="ghost" leadingIcon={<ChevronLeft />} title={t("btw.openConversation")} onClick={() => usePocketStore.getState().setChatTarget(target)}>
            <span className="max-w-[9rem] truncate">{seat.displayName}</span>
          </GuildButton>
        }
      />
    );
  }
  return (
    <WorkbenchPaneLayout
      header={header}
      footer={<QuestComposer seat={seat} child={child} />}
      defaultScroll="bottom"
    >
      {summaryOnly ? <p className="mb-3 text-[11.5px] text-ink-muted">{t("pocket.chatSummaryNote")}</p> : null}
      <QuestChatTab seat={seat} child={child} surface="pocket" />
    </WorkbenchPaneLayout>
  );
}

export function MobileChatTab(): ReactElement {
  const { t } = useI18n();
  const snapshot = useGuildStore((state) => state.snapshot);
  const chosen = usePocketStore((state) => state.chatTarget);
  const setChatTarget = usePocketStore((state) => state.setChatTarget);
  const seats = useMemo(() => liveSeats(snapshot), [snapshot]);

  const options = useMemo<GuildSelectOption<string>[]>(() => {
    const result: GuildSelectOption<string>[] = [];
    for (const pod of snapshot?.projects ?? []) {
      if (pod.orphanedAt !== null) continue;
      result.push({ value: encodeTarget({ kind: "pod", projectId: pod.id }), label: `◆ ${pod.name} · ${t("roster.projectTalk")}` });
      for (const seat of seats.filter((candidate) => candidate.projectId === pod.id)) {
        result.push({ value: encodeTarget({ kind: "seat", seatId: seat.seatId }), label: `${seat.displayName} · ${t(`seat.role.${seat.seatRole}`)}` });
        const runtime = snapshot?.runtimes.find((candidate) => candidate.seatId === seat.seatId);
        for (const child of runtime?.subagents ?? []) {
          result.push({ value: encodeTarget({ kind: "child", seatId: seat.seatId, childId: child.childId }), label: `   ↳ ${child.nickname} · ${child.roleLabel}` });
        }
      }
    }
    return result;
  }, [snapshot, seats, t]);

  const fallback = options[0] ? parseTarget(options[0].value) : null;
  const target = chosen && options.some((option) => option.value === encodeTarget(chosen)) ? chosen : fallback;
  const threadKey = target ? chatTargetKey(target) : null;
  useEffect(() => {
    useChatUnreadStore.getState().setPocketVisibleThread(threadKey);
    return () => {
      useChatUnreadStore.getState().setPocketVisibleThread(null);
    };
  }, [threadKey]);

  if (!target) return <p className="py-12 text-center text-[13px] text-ink-muted">{t("chat.empty")}</p>;
  const value = encodeTarget(target);
  const header = <PocketChatHeader target={target} value={value} options={options} onChange={(next) => setChatTarget(parseTarget(next))} />;
  return target.kind === "pod" ? <ProjectTalkPane key={value} projectId={target.projectId} header={header} surface="pocket" /> : <SeatChat key={value} target={target} header={header} />;
}
