/** The page list of the documentation, once for both languages. The sidebar and the page order come from here. */
import type { DefaultTheme } from "vitepress";

export type Lang = "zh" | "en";
type Text = Readonly<Record<Lang, string>>;
type Page = readonly [path: string, zh: string, en: string];
interface Group { title: Text; pages: readonly Page[] }

const GUIDE: readonly Group[] = [
  {
    title: { zh: "开始使用", en: "Getting started" },
    pages: [
      ["guide/", "认识 Agent Connect", "Meet Agent Connect"],
      ["guide/install", "安装与首次设置", "Install and set up"],
      ["guide/first-task", "交出第一份委托", "Your first task"],
    ],
  },
  {
    title: { zh: "日常使用", en: "Everyday use" },
    pages: [
      ["guide/guildhouse", "公会小屋界面", "Around the Guildhouse"],
      ["guide/projects", "项目与工作区", "Projects and workspaces"],
      ["guide/agents", "代理与人设", "Agents and personas"],
      ["guide/chat", "对话与任务", "Chat and tasks"],
      ["guide/approvals", "信任与审批", "Trust and approvals"],
      ["guide/workbench", "工作台与产物", "Workbench and artifacts"],
      ["guide/changes", "改动、审阅与 Git", "Changes, review and Git"],
    ],
  },
  {
    title: { zh: "进阶", en: "Going further" },
    pages: [
      ["guide/teamwork", "多代理协作", "Agent teamwork"],
      ["guide/automation", "自动唤醒与额度", "Auto-wake and usage limits"],
      ["guide/remote", "远程访问", "Remote access"],
      ["guide/build-mode", "建造模式", "Build Mode"],
      ["guide/coins", "金币与犒劳", "Coins and treats"],
    ],
  },
  {
    title: { zh: "查阅", en: "Reference" },
    pages: [
      ["guide/settings", "设置总览", "All settings"],
      ["guide/shortcuts", "快捷键", "Keyboard shortcuts"],
      ["guide/data", "数据、更新与备份", "Data, updates and backups"],
      ["guide/cli", "acr 命令行", "The acr command"],
      ["guide/troubleshooting", "故障排查", "Troubleshooting"],
    ],
  },
];

const DEV: readonly Group[] = [
  {
    title: { zh: "上手", en: "Start here" },
    pages: [
      ["dev/", "开发环境", "Development setup"],
      ["dev/repository", "仓库结构", "Repository layout"],
      ["dev/conventions", "编码与文案规范", "Code and wording rules"],
      ["dev/testing", "测试", "Testing"],
      ["dev/release", "打包与发布", "Packaging and releases"],
    ],
  },
  {
    title: { zh: "架构", en: "Architecture" },
    pages: [
      ["dev/architecture", "系统架构", "System overview"],
      ["dev/turn", "一条消息的旅程", "The path of a message"],
      ["dev/storage", "数据库与迁移", "Database and schema steps"],
      ["dev/security", "安全模型", "Security model"],
    ],
  },
  {
    title: { zh: "模块", en: "Modules" },
    pages: [
      ["dev/drivers", "CLI 驱动", "CLI drivers"],
      ["dev/new-driver", "接入新的 CLI", "Add a CLI driver"],
      ["dev/mcp", "房间工具与本地 IPC", "Room tools and local IPC"],
      ["dev/remote-server", "远程服务", "Remote server"],
      ["dev/frontend", "前端", "Front end"],
      ["dev/campus", "3D 小屋引擎", "3D Guildhouse engine"],
    ],
  },
];

const base = (lang: Lang): string => (lang === "zh" ? "/" : "/en/");

function group(groups: readonly Group[], lang: Lang): DefaultTheme.SidebarItem[] {
  return groups.map(({ title, pages }) => ({
    text: title[lang],
    items: pages.map(([path, zh, en]) => ({ text: lang === "zh" ? zh : en, link: base(lang) + path })),
  }));
}

export function sidebar(lang: Lang): DefaultTheme.SidebarMulti {
  return { [`${base(lang)}guide/`]: group(GUIDE, lang), [`${base(lang)}dev/`]: group(DEV, lang) };
}

export function nav(lang: Lang): DefaultTheme.NavItem[] {
  return [
    { text: lang === "zh" ? "用户指南" : "User guide", link: `${base(lang)}guide/`, activeMatch: `^${base(lang)}guide/` },
    { text: lang === "zh" ? "开发文档" : "Developer docs", link: `${base(lang)}dev/`, activeMatch: `^${base(lang)}dev/` },
  ];
}
