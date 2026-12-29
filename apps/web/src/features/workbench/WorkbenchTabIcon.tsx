/** Tab identity for the Guild Workbench: live labels plus the composite agent / pod + view icon. */
import type { ProjectPod, SeatInstance } from "@acr/shared-types";
import {
  Activity,
  ClipboardList,
  FileCode2,
  FileDiff,
  FileText,
  Gift,
  GitCompareArrows,
  MessageCircleQuestion,
  MessageSquare,
  MessagesSquare,
  Paperclip,
  ScrollText,
  User,
  Users,
} from "lucide-react";
import type { LucideIcon } from "lucide-react";
import type { ReactElement } from "react";

import { useI18n } from "../../i18n";
import { useBtwStore, usePod, useSeat, useSubagent } from "../../stores";
import { CharacterPortraitFrame, seatVisualFamily } from "../../ui";
import type { WorkbenchTab, WorkbenchTabKind } from "./workbenchTypes";

/** Tab kinds whose content belongs to one agent: they show the agent's mini avatar. */
const AGENT_SCOPED: ReadonlySet<WorkbenchTabKind> = new Set<WorkbenchTabKind>(["seat_chat", "changes", "subagents", "seat_profile", "seat_treats", "btw"]);

export const WORKBENCH_KIND_ICON: Readonly<Record<WorkbenchTabKind, LucideIcon>> = {
  seat_chat: MessageSquare,
  changes: GitCompareArrows,
  project_changes: GitCompareArrows,
  subagents: Users,
  seat_profile: User,
  seat_treats: Gift,
  project_talk: MessagesSquare,
  whiteboard: ClipboardList,
  artifact: FileCode2,
  attachment: Paperclip,
  file: FileText,
  diff: FileDiff,
  activity: Activity,
  roster: Users,
  dev_log: ScrollText,
  btw: MessageCircleQuestion,
};

export function isAgentScopedTab(kind: WorkbenchTabKind): boolean {
  return AGENT_SCOPED.has(kind);
}

function baseName(relPath: string): string {
  const normalized = relPath.replace(/\\/g, "/");
  return normalized.slice(normalized.lastIndexOf("/") + 1) || relPath;
}

export interface WorkbenchTabMeta {
  label: string;
  seat: SeatInstance | null;
  pod: ProjectPod | null;
}

/** Live label, seat, and pod for a tab (names follow renames; stored titles are only a fallback). */
export function useWorkbenchTabMeta(tab: WorkbenchTab): WorkbenchTabMeta {
  const { t } = useI18n();
  const seat = useSeat(tab.seatId ?? null);
  const child = useSubagent(tab.seatId ?? null, tab.childId ?? null);
  const pod = usePod(tab.projectId ?? seat?.projectId ?? null);
  const btwTitle = useBtwStore((state) => (tab.btwId === undefined ? "" : (state.byId[tab.btwId]?.title ?? "")));
  const seatName = child?.nickname ?? seat?.displayName ?? tab.title;
  const podName = pod?.name ?? tab.title;

  let label: string;
  switch (tab.kind) {
    case "seat_chat":
      label = seatName;
      break;
    case "changes":
      label = `${seatName} · ${t("inspector.tab.changes")}`;
      break;
    case "subagents":
      label = `${seatName} · ${t("inspector.tab.subagents")}`;
      break;
    case "seat_profile":
      label = `${seatName} · ${t("inspector.tab.profile")}`;
      break;
    case "seat_treats":
      label = `${seatName} · ${t("inspector.tab.treats")}`;
      break;
    case "project_talk":
      label = podName;
      break;
    case "project_changes":
      label = `${podName} · ${t("changes.title")}`;
      break;
    case "whiteboard":
      label = `${podName} · ${t("workbench.rail.whiteboard")}`;
      break;
    case "artifact":
      label = tab.artifactId === undefined ? `${t("workbench.rail.artifacts")} · ${podName}` : tab.title;
      break;
    case "attachment":
      label = tab.title;
      break;
    case "file":
    case "diff":
      label = tab.relPath === undefined ? tab.title : baseName(tab.relPath);
      break;
    case "activity":
      label = t("workbench.rail.activity");
      break;
    case "roster":
      label = t("workbench.rail.roster");
      break;
    case "dev_log":
      label = t("workbench.rail.devLog");
      break;
    case "btw":
      label = t("btw.tab.label", { name: btwTitle || seatName });
      break;
  }
  return { label, seat, pod };
}

/** Composite tab icon: agent mini-avatar or pod colour dot, paired with the Lucide view icon. */
export function WorkbenchTabIcon({ tab, seat, pod }: { tab: WorkbenchTab; seat: SeatInstance | null; pod: ProjectPod | null }): ReactElement {
  const ViewIcon = WORKBENCH_KIND_ICON[tab.kind];
  const agentScoped = AGENT_SCOPED.has(tab.kind);
  return (
    <span aria-hidden="true" className="inline-flex flex-none items-center gap-1">
      {agentScoped ? (
        seat ? (
          <CharacterPortraitFrame family={seatVisualFamily(seat)} name={seat.displayName} seatRole={tab.childId ? "worker" : seat.seatRole} size={16} showCrown={false} framed={false} />
        ) : (
          <span className="size-2 rounded-full bg-ink-muted/60" />
        )
      ) : pod ? (
        <span className="size-2 rounded-full ring-1 ring-ink/30" style={{ backgroundColor: pod.accentColor }} />
      ) : null}
      <ViewIcon size={13} strokeWidth={2.2} className="opacity-70" />
    </span>
  );
}
