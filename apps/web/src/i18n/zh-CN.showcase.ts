import type { enShowcase } from "./en.showcase";

/** 简体中文：项目展厅与管理、项目地毯开局、建造模式朝向徽章文案，键与占位符必须与英文完全一致。 */
export const zhCNShowcase: { readonly [K in keyof typeof enShowcase]: string } = {
  "showcase.projectSettings.changed": "项目设置已更改。代理运行时会停用这些设置。",
  "showcase.projectSettings.unreadable": "无法读取项目设置。代理运行时会停用这些设置。",
  "showcase.projectSettings.accept": "使用新设置",
  "showcase.projectSettings.stale": "项目设置文件再次更改。",
  // ── 项目展厅 ─────────────────────────────────────────────────
  "showcase.subtitle": "每个公会项目与它的成员，一览无余",
  "showcase.operation": "项目编辑",
  "showcase.selector": "公会项目",
  "showcase.archived": "已归档",
  "showcase.newProject": "新建项目",
  "showcase.newProject.hint": "在建造模式中铺一张项目地毯，即可创建新小队",
  "showcase.newProject.unavailable": "创建项目需要在桌面端公会小屋使用建造模式",
  "showcase.empty.title": "还没有项目",
  "showcase.empty.body": "在建造模式中铺一张项目地毯，创建你的第一个公会项目吧！",
  "showcase.archivedNote": "该项目正在项目收纳架中休息。铺一张项目地毯或放一张书桌即可让它回归。",
  "showcase.openStorage": "打开项目收纳架",
  "showcase.unavailable": "当前连接暂不支持编辑项目。",

  // ── 实时工作区遥测 ───────────────────────────────────────────
  "showcase.hero.telemetry": "实时工作区",
  "showcase.hero.branch": "Git 分支：{branch}",
  "showcase.hero.noBranch": "未检测到分支",
  "showcase.hero.worktrees": "{count} 个活跃 Worktree",
  "showcase.hero.worktreesUnknown": "Worktree 请在桌面端查看",
  "showcase.hero.quests": "{count} 个进行中的任务",
  "showcase.hero.approvals": "{count} 项待你处理",
  "showcase.hero.carpet": "地毯 {w} × {h}",
  "showcase.hero.summaryNote": "远程摘要：分支与 Worktree 详情请在桌面应用中查看。",

  // ── 基本信息与仓库 ───────────────────────────────────────────
  "showcase.identity.title": "基本信息与仓库",
  "showcase.identity.description": "重命名项目、挑选强调色与徽记，并绑定仓库文件夹。",
  "showcase.identity.repoDesktopOnly": "仅限桌面端",
  "showcase.identity.repoHidden": "远程设备上已隐藏",
  "showcase.identity.repoRemoteNote": "仓库文件夹位于主机电脑上，只能在桌面应用中修改。",
  "showcase.identity.reset": "重置",
  "showcase.identity.saved": "{name} 已更新",
  "showcase.identity.nameInvalid": "项目名称必须为单行且不能包含控制字符。",

  // ── 工作区预算 ───────────────────────────────────────────────
  "showcase.usage.title": "用量",
  "showcase.usage.more": "全部统计",
  "showcase.worktrees.title": "独立 Worktree",
  "showcase.worktrees.description": "为了让多个代理同时写代码而互不影响，应用创建的仓库副本。",
  "showcase.worktrees.off": "不使用 Worktree",
  "showcase.worktrees.off.on": "所有代理都在你的文件夹中工作，轮流进行。已有 Worktree 的代理会继续使用它，直到你将其移除。",
  "showcase.worktrees.off.off": "第一个代理在你的文件夹中工作，其他代理各自使用独立 Worktree，以便同时写代码。",
  "showcase.worktrees.owner": "为 {name} 创建",
  "showcase.worktrees.ownerGone": "已退役的代理",
  "showcase.worktrees.inUse": "使用中",
  "showcase.worktrees.missing": "文件夹已不存在",
  "showcase.worktrees.dirty": "有未提交的修改",
  "showcase.worktrees.commits": "仅存于此的提交：{count}",
  "showcase.worktrees.remove": "移除",
  "showcase.worktrees.removeRisky": "仍然移除",
  "showcase.worktrees.ask": "要移除此文件夹吗？它的分支会保留在仓库中。",
  "showcase.worktrees.askRisky": "此文件夹里可能有别处没有的工作。移除会永久删除未提交的修改，已提交的内容仍保留在分支上。",
  "showcase.worktrees.removed": "已移除 Worktree {branch}",
  "showcase.worktrees.removedKeptBranch": "已移除 Worktree，保留分支 {branch}",
  "showcase.budgets.unknown": "未知",

  // ── 就座的代理 ─────────────────────────────────────────────
  "showcase.roster.title": "就座的代理",
  "showcase.roster.empty": "这个项目还没有伙伴就座。",
  "showcase.roster.open": "在伙伴详情中打开 {name}",

  // ── 快捷操作与小队整合官 ─────────────────────────────────────
  "showcase.actions.title": "快捷操作",
  "showcase.actions.projectTalkHint": "向项目总管下达目标",
  "showcase.queue.count": "{count} 个待合并",
  "showcase.queue.conflicts": "{count} 个冲突",
  "showcase.queue.conflictOne": "1 个冲突",
  "showcase.queue.jump": "在项目对话中打开",
  "showcase.queue.show": "展开合并队列",
  "showcase.queue.hide": "收起合并队列",

  // ── 命令面板与项目地毯 ───────────────────────────────────────
  "cmdk.action.showcase": "管理项目与就座的代理",
  "projectSetup.carpetLabel": "{name} · 项目地毯",

  // ── 建造模式朝向（0=东南，1=西南，2=西北，3=东北） ───────────
  "build.rotate.aria": "旋转（R），当前朝向{facing}",
  "build.facing.0": "东南",
  "build.facing.1": "西南",
  "build.facing.2": "西北",
  "build.facing.3": "东北",
  "build.facingName.0": "东南",
  "build.facingName.1": "西南",
  "build.facingName.2": "西北",
  "build.facingName.3": "东北",

  // ── 工作区信任与本地路径补全 ─────────────────────────────────
  "workspace.trust.button": "信任工作区",
  "workspace.trust.revoke": "取消信任",
  "workspace.trust.trustedToast": "已信任该工作区",
  "workspace.trust.untrustedToast": "已取消该工作区信任",
  "workspace.trust.needsRepo": "请先填写仓库文件夹",
  "workspace.trust.unavailable": "工作区信任仅可在桌面端修改。",
  "workspace.path.suggestions": "本地路径建议",
  "workspace.path.browse": "选择文件夹",
  "projectSetup.trustNow": "创建后审查并信任此文件夹",
  "showcase.permissions.title": "代理权限",
  "showcase.permissions.description": "此项目中的所有代理都以此模式运行，新代理也从此模式开始。",
  "showcase.permissions.full_control": "不使用沙盒。从不等待许可，提问仍会送达。",
  "showcase.permissions.others": "此处有 {count} 个代理使用其他模式。",
  "showcase.permissions.others.one": "此处有 {count} 个代理使用其他模式。",
  "showcase.permissions.applyAll": "全部应用",
  "showcase.permissions.confirm": "{name} 中的所有代理都会在没有沙盒的情况下无需你的许可执行任何命令，包括删除与网络请求。提问仍会送到你这里。仅限你信任的文件夹。",
};
