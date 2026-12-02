import type { ActivityTranslationKey } from "./en.activity";

/**
 * 简体中文公会动态时间线词典（Wave 3）。
 * 必须与 `EN_ACTIVITY` 的键与占位符完全一致。
 */
export const ZH_CN_ACTIVITY = {
  "activity.title": "公会动态",
  "activity.subtitle": "伙伴们的实时工作时间线",
  "activity.ariaLabel": "公会动态时间线",
  "activity.openButton": "动态",
  "activity.unreadBadge": "{count} 条未读",
  "activity.refresh": "刷新",
  "activity.loading": "正在加载动态...",
  "activity.filter.ariaLabel": "按分类筛选动态",
  "activity.filter.all": "全部",
  "activity.filter.turns": "回合",
  "activity.filter.approvals": "审批",
  "activity.filter.subagents": "子代理",
  "activity.filter.workspace": "公会与建造",
  "activity.projectFilter.ariaLabel": "按项目小队筛选",
  "activity.projectFilter.all": "全部小队",
  "activity.kind.turn_started": "回合开始",
  "activity.kind.turn_completed": "回合完成",
  "activity.kind.approval_requested": "请求审批",
  "activity.kind.approval_resolved": "审批已处理",
  "activity.kind.subagent_spawned": "派发子代理",
  "activity.kind.subagent_finished": "子代理完成",
  "activity.kind.whiteboard_updated": "白板更新",
  "activity.kind.reward_granted": "发放奖励",
  "activity.kind.build_edited": "建造调整",
  "activity.jump.seat": "定位 {name}",
  "activity.jump.project": "定位 {name}",
  "activity.jump.generic": "定位",
  "activity.empty.title": "暂无符合条件的动态",
  "activity.empty.all": "新的回合、审批、白板留言和建造记录会实时显示在这里。",
  "activity.empty.filtered": "试试切换其他分类或查看全部小队。",
  "activity.empty.reset": "显示全部动态",
  "activity.time.justNow": "刚刚",
  "activity.time.minutesAgo": "{count} 分钟前",
  "activity.time.hoursAgo": "{count} 小时前",
  "activity.time.daysAgo": "{count} 天前",
  "activity.count": "{shown} / {total} 条",
} as const satisfies Record<ActivityTranslationKey, string>;
