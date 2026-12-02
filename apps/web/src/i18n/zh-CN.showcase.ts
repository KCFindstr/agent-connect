import type { enShowcase } from "./en.showcase";

/** 简体中文：项目展厅与管理、项目地毯开局、建造模式朝向徽章文案，键与占位符必须与英文完全一致。 */
export const zhCNShowcase: { readonly [K in keyof typeof enShowcase]: string } = {
  // ── 项目展厅 ─────────────────────────────────────────────────
  "showcase.subtitle": "每个公会项目、它的成员与预算，一览无余",
  "showcase.operation": "项目编辑",
  "showcase.selector": "公会项目",
  "showcase.archived": "已归档",
  "showcase.newProject": "新建项目",
  "showcase.newProject.hint": "在建造模式中铺一张项目地毯，即可创建新小队",
  "showcase.newProject.unavailable": "创建项目需要在桌面端园区使用建造模式",
  "showcase.empty.title": "还没有项目",
  "showcase.empty.body": "在建造模式中铺一张项目地毯，创建你的第一个公会项目吧！",
  "showcase.archivedNote": "该项目正在项目仓库中休息。铺一张项目地毯或放一张书桌即可让它回归。",
  "showcase.openStorage": "打开项目仓库",
  "showcase.unavailable": "当前连接暂不支持编辑项目。",

  // ── 实时工作区遥测 ───────────────────────────────────────────
  "showcase.hero.telemetry": "实时工作区",
  "showcase.hero.branch": "Git 分支：{branch}",
  "showcase.hero.noBranch": "未检测到分支",
  "showcase.hero.worktrees": "{count} 个活跃工作树",
  "showcase.hero.worktreesUnknown": "工作树请在桌面端查看",
  "showcase.hero.quests": "{count} 个进行中的任务",
  "showcase.hero.approvals": "{count} 个待审批",
  "showcase.hero.carpet": "地毯 {w} × {h}",
  "showcase.hero.summaryNote": "远程摘要：分支与工作树详情请在桌面应用中查看。",

  // ── 身份与仓库 ───────────────────────────────────────────────
  "showcase.identity.title": "身份与仓库",
  "showcase.identity.description": "重命名项目、挑选强调色与徽记，并绑定仓库文件夹。",
  "showcase.identity.repoDesktopOnly": "仅限桌面端",
  "showcase.identity.repoHidden": "远程设备上已隐藏",
  "showcase.identity.repoRemoteNote": "仓库文件夹位于主机电脑上，只能在桌面应用中修改。",
  "showcase.identity.reset": "重置",
  "showcase.identity.saved": "{name} 已更新",
  "showcase.identity.nameInvalid": "项目名称必须为单行且不能包含控制字符。",

  // ── 工作区预算 ───────────────────────────────────────────────
  "showcase.budgets.title": "工作区预算",
  "showcase.budgets.description": "实时用量与本项目上限的对比。留空即不设上限。",
  "showcase.budgets.turns": "每小时回合",
  "showcase.budgets.tokens": "每小时令牌",
  "showcase.budgets.spend": "每日花费",
  "showcase.budgets.cap": "{metric}上限",
  "showcase.budgets.ofCap": "{value} / {cap}",
  "showcase.budgets.invalid": "请输入正数，或留空表示不设上限。",
  "showcase.budgets.unknown": "未知",
  "showcase.budgets.clear": "清除上限",
  "showcase.budgets.clearing": "将清除上限",
  "showcase.budgets.save": "保存上限",
  "showcase.budgets.saved": "预算上限已保存",

  // ── 就座的智能体 ─────────────────────────────────────────────
  "showcase.roster.title": "就座的智能体",
  "showcase.roster.empty": "这个项目还没有伙伴就座。",
  "showcase.roster.open": "在检查器中打开 {name}",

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
  "cmdk.action.showcase": "管理项目、预算与就座的智能体",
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
  "projectSetup.trustNow": "同时信任此工作区",
};
