/**
 * English Activity Timeline strings (Wave 3).
 * Spread `...EN_ACTIVITY` into `en.ts`; `zh-CN.activity.ts` mirrors every key and placeholder.
 */
export const EN_ACTIVITY = {
  "activity.title": "Guild Activity",
  "activity.subtitle": "Live timeline across your companions",
  "activity.ariaLabel": "Guild Activity timeline",
  "activity.openButton": "Activity",
  "activity.unreadBadge": "{count} unread",
  "activity.refresh": "Refresh",
  "activity.loading": "Loading activity...",
  "activity.filter.ariaLabel": "Filter activity by category",
  "activity.filter.all": "All",
  "activity.filter.turns": "Turns",
  "activity.filter.approvals": "Approvals",
  "activity.filter.subagents": "Subagents",
  "activity.filter.workspace": "Guild & Build",
  "activity.projectFilter.ariaLabel": "Filter by Project Pod",
  "activity.projectFilter.all": "All pods",
  "activity.kind.turn_started": "Turn started",
  "activity.kind.turn_completed": "Turn finished",
  "activity.kind.approval_requested": "Approval requested",
  "activity.kind.approval_resolved": "Approval resolved",
  "activity.kind.subagent_spawned": "Subagent spawned",
  "activity.kind.subagent_finished": "Subagent finished",
  "activity.kind.whiteboard_updated": "Whiteboard",
  "activity.kind.reward_granted": "Reward",
  "activity.kind.build_edited": "Build edit",
  "activity.jump.seat": "Focus {name}",
  "activity.jump.project": "Focus {name}",
  "activity.jump.generic": "Focus",
  "activity.empty.title": "No matching activity",
  "activity.empty.all": "New turns, approvals, whiteboard notes, and build edits will stream in here live.",
  "activity.empty.filtered": "Try another category or switch back to all pods.",
  "activity.empty.reset": "Show all activity",
  "activity.time.justNow": "just now",
  "activity.time.minutesAgo": "{count}m ago",
  "activity.time.hoursAgo": "{count}h ago",
  "activity.time.daysAgo": "{count}d ago",
  "activity.count": "{shown} of {total}",
} as const satisfies Record<string, string>;

export type ActivityTranslationKey = keyof typeof EN_ACTIVITY;
