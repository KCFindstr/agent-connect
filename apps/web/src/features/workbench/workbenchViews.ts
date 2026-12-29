/** Presentation metadata for the Guild Workbench view openers (Activity Rail buttons and the `+` menu). */
import { Activity, ClipboardList, FileCode2, Gift, GitCompareArrows, MessageSquare, MessagesSquare, ScrollText, User, Users } from "lucide-react";
import type { LucideIcon } from "lucide-react";

import type { TranslationKey } from "../../i18n";
import { useGuildStore } from "../../stores";
import { useDevModeOn } from "../dev-log/useClientLogReport";
import type { WorkbenchTabKind } from "./workbenchTypes";
import { MAX_WORKBENCH_GROUPS, type WorkbenchMode } from "./workbenchTypes";
import type { WorkbenchView } from "./workbenchOpeners";

export interface WorkbenchViewMeta {
  view: WorkbenchView;
  labelKey: TranslationKey;
  icon: LucideIcon;
  /** Tab kinds that count as this view being on screen (the rail's active indicator). */
  kinds: readonly WorkbenchTabKind[];
}

export const WORKBENCH_VIEW_META: readonly WorkbenchViewMeta[] = [
  { view: "chat", labelKey: "workbench.rail.chat", icon: MessageSquare, kinds: ["seat_chat"] },
  { view: "project_talk", labelKey: "workbench.rail.projectTalk", icon: MessagesSquare, kinds: ["project_talk"] },
  { view: "whiteboard", labelKey: "workbench.rail.whiteboard", icon: ClipboardList, kinds: ["whiteboard"] },
  { view: "artifacts", labelKey: "workbench.rail.artifacts", icon: FileCode2, kinds: ["artifact", "file"] },
  { view: "changes", labelKey: "workbench.rail.changes", icon: GitCompareArrows, kinds: ["project_changes"] },
  { view: "activity", labelKey: "workbench.rail.activity", icon: Activity, kinds: ["activity"] },
  { view: "roster", labelKey: "workbench.rail.roster", icon: Users, kinds: ["roster"] },
];

const DEV_LOG_VIEW: WorkbenchViewMeta = { view: "dev_log", labelKey: "workbench.rail.devLog", icon: ScrollText, kinds: ["dev_log"] };
const VIEWS_WITH_DEV_LOG: readonly WorkbenchViewMeta[] = [...WORKBENCH_VIEW_META, DEV_LOG_VIEW];

/** The view openers of the rail and the `+` menu: the log only in developer mode, on a device that may read it. */
export function useWorkbenchViews(): readonly WorkbenchViewMeta[] {
  const canRead = useGuildStore((state) => state.capabilities.devLog);
  const on = useDevModeOn();
  return canRead && on ? VIEWS_WITH_DEV_LOG : WORKBENCH_VIEW_META;
}

/** Seat-scoped inspector views offered in the tab-bar `+` menu without crowding the Activity Rail. */
export const WORKBENCH_EXTRA_TAB_VIEWS: readonly WorkbenchViewMeta[] = [
  { view: "profile", labelKey: "inspector.tab.profile", icon: User, kinds: ["seat_profile"] },
  { view: "subagents", labelKey: "inspector.tab.subagents", icon: Users, kinds: ["subagents"] },
  { view: "seat_changes", labelKey: "inspector.tab.changes", icon: GitCompareArrows, kinds: ["changes"] },
  { view: "treats", labelKey: "inspector.tab.treats", icon: Gift, kinds: ["seat_treats"] },
];

export interface RailControlState {
  /** No tab to split, or the column cap is reached. */
  splitDisabled: boolean;
  fullscreen: boolean;
  /** The expand / dock toggle names where it leads. */
  toggleLabelKey: TranslationKey;
}

/** What the Activity Rail's layout controls offer for the current workbench. */
export function railControlState(input: { mode: WorkbenchMode; groupCount: number; hasActiveTab: boolean }): RailControlState {
  const fullscreen = input.mode === "fullscreen";
  return {
    splitDisabled: input.groupCount >= MAX_WORKBENCH_GROUPS || !input.hasActiveTab,
    fullscreen,
    toggleLabelKey: fullscreen ? "workbench.rail.dockPanel" : "workbench.rail.expandFullscreen",
  };
}

/** Whether a view opener has a live target to open right now (shared by the Activity Rail and the `+` menu). */
export function isWorkbenchViewAvailable(view: WorkbenchView, availability: { hasSeat: boolean; hasPod: boolean }): boolean {
  if (view === "chat" || view === "seat_changes" || view === "profile" || view === "subagents" || view === "treats") return availability.hasSeat;
  if (view === "activity" || view === "roster" || view === "dev_log") return true;
  return availability.hasPod;
}

/** The view openers whose tab kind is on screen. */
export function activeRailViews(kind: WorkbenchTabKind | null): WorkbenchView[] {
  return kind === null ? [] : WORKBENCH_VIEW_META.filter((meta) => meta.kinds.includes(kind)).map((meta) => meta.view);
}
