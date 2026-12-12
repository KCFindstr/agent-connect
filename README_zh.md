# Agent Connect! Re: Code

[English](./README.md) | **简体中文**

[![源代码许可：MIT](https://img.shields.io/badge/Code-MIT-blue.svg)](./LICENSE)
[![美术包许可：CC BY-NC-SA 4.0](https://img.shields.io/badge/Art%20Packs-CC%20BY--NC--SA%204.0-gold.svg)](./NOTICE.md)
[![技术栈：Rust + Tauri v2 + React + Three.js](https://img.shields.io/badge/Stack-Rust%20%7C%20Tauri%20v2%20%7C%20React%20%7C%20Three.js-teal.svg)](#文档导航)

让 **Claude Code**、**Codex** 与 **Antigravity（`agy`）/ ACP** 编程伙伴并肩协作的跨平台桌面 **公会小屋**。由纯 Rust 本地守护进程、内联工具审批、可选 Git Worktree 隔离与 Three.js 实时 3D 房间驱动。

> [!WARNING]
> **不稳定 Alpha 版本提示**：Agent Connect! Re: Code 目前处于早期不稳定 Alpha 阶段。欢迎下载测试并反馈问题，但请避免将其用于重要或生产环境工作流。

![Agent Connect! Re: Code 公会小屋总览](./docs/images/zh-guildhouse-overview.png)

> 每位代理均运行在你本机已安装并登录个人账户的官方编程 CLI 上。Agent Connect! Re: Code 不会将你的代码或对话上传至任何第三方云服务。

---

## 核心特性

- **实时交互 3D 公会小屋与建造模式**：以 **项目小队** 组织多个仓库，内置「现代工作室」、「暖阳奇幻公会」、「赛博霓虹阁楼」三套场景主题与昼夜光照；进入 **建造模式**（`Ctrl/Cmd+Shift+B`）自由布置工位、地毯与家具并支持撤销/重做及 JSON 布局导入导出，按 `H` 切换沉浸模式。
- **多标签公会工作台**：停靠于 3D 房间右侧（`Ctrl/Cmd+B`）或一键全屏拆分为最多 **4 列可调宽分栏**，配常驻活动栏、输入框实时模型/推理强度/审批模式切换、内联审批与多问题问答卡片、**项目对话** 以及三栏式 **公会白板**（通讯频道、任务清单与置顶产物）。
- **富文本输出与代码/图片审阅**：输入框上方展示实时 CLI 任务进度条，支持带方向指示的伙伴互传消息、逐轮与未提交工作区差异查看、行级/旧新版 Diff 与图片框选批注、一键 **请求伙伴审阅**、会话与文件检查点撤回，以及受隔离的内嵌/置顶 HTML 产物预览（桌面端采用 `acr-artifact://` 协议）。
- **默认未信任的安全防护**：新绑定仓库默认处于未信任的「手动审批」模式并隔离项目 Hook 与 MCP；审查后可在 **项目展厅** 解锁「工作区自动」、「智能审批」或单代理「完全控制」，并配置项目自定义指令与 Worktree 策略。
- **原生应用内自动更新**：基于 Tauri 原生更新组件校验 GitHub Releases 上的 `latest.json` 与 `minisign` 签名，支持后台自动下载、自定义检查间隔与一键安装重启。
- **可选远程随行、远程电脑与无界面模式**：默认关闭。开启后可通过局域网 HTTP 或自建 HTTPS 代理接入 **随行模式**（手机）或完整桌面体验的 **远程电脑模式**（`companion:desktop`），受 Argon2id 口令与限时 6 位二维码配对保护；也支持在无桌面服务器上直接运行 `acr-daemon` + `acr companion`。

![实时任务清单、伙伴互传消息与差异行级审阅](./docs/images/zh-workbench-review.png)

完整功能说明（六标签项目设置、建造模式、产物预览、窗口控制与远程访问配置）请参阅 **[用户指南](./docs/user-guide.zh-CN.md)**。

---

## 快速开始

### 下载预编译桌面安装包

1. 前往 **[GitHub Releases](https://github.com/KCFindstr/agent-connect/releases)** 下载对应系统（Windows、macOS 或 Linux）的最新安装包（附 `SHA256SUMS.txt` 校验文件）。
2. 启动 **Agent Connect! Re: Code** 并跟随 **设置向导** 检查 CLI、绑定项目目录、配置伙伴并发送测试提示词。

### 从源码运行

环境要求：**Rust**（stable）、**Node.js 22+**、**pnpm 12+** 及平台 Tauri v2 编译依赖（详见 [开发者指南](./docs/dev-guide.zh-CN.md#1-环境准备)）。

```bash
git clone https://github.com/KCFindstr/agent-connect.git
cd agent-connect
pnpm install
pnpm dev
```

`pnpm dev` 会在 `http://localhost:1420` 启动 Vite 前端、编译本地 `acr` CLI 侧车并启动内嵌 Rust 守护进程的 Tauri 桌面应用。如需仅在浏览器中体验界面，可运行 `pnpm dev:web` 启动本地 **演示沙盒**。

---

## 连接你的编程 CLI

在终端安装并登录至少一个官方 CLI，随后在 **设置 -> 工具与信任** 中点击「重新检查」：

| 编程运行框架 | 官方文档 / 安装 | 终端登录命令 | 特性说明 |
| :--- | :--- | :--- | :--- |
| **Claude Code** | [Claude Code](https://code.claude.com/docs) | `claude auth login` | 支持技能、Plan 模式、会话撤回与原生文件检查点回滚 |
| **Codex** | [OpenAI Codex CLI](https://github.com/openai/codex) | `codex login` | 支持技能、Plan 模式、会话撤回、细粒度沙盒审批与协作子代理直连 |
| **Antigravity（`agy`）** | [Antigravity CLI](https://www.antigravity.google/docs) | `agy acp --login` | 通过 ACP（`agy acp --stdio`）接入，支持轮次中实时引导与逐轮变更记录 |

- **工作区与 Git Worktree**：默认共享已绑定的项目目录，修改会实时反映在你的编辑器中。如需隔离并行代理，可在 **项目展厅 -> 工作区与 Git** 中开启 **使用 Worktree**（无法创建 Worktree 时，新轮次会失败并提示原因；关闭后已有工作区与文件会保留）。
- **快捷键**：随时按 `Ctrl/Cmd+K` 打开 **命令面板**，或在 **设置 -> 快捷键** 查看完整绑定。

---

## 文档导航

| 文档 | 简体中文 | English |
| :--- | :--- | :--- |
| **用户指南**（完整工作流、Worktree、审批、产物、建造模式、自动更新、远程随行/远程电脑） | [`docs/user-guide.zh-CN.md`](./docs/user-guide.zh-CN.md) | [`docs/user-guide.md`](./docs/user-guide.md) |
| **开发者指南**（环境配置、常用命令、测试、桌面打包、CI 发布、i18n 与安全红线） | [`docs/dev-guide.zh-CN.md`](./docs/dev-guide.zh-CN.md) | [`docs/dev-guide.md`](./docs/dev-guide.md) |
| **系统架构与驱动协议**（守护进程、五轴状态机、序列化约定、原生审批映射、驱动协议、`acr_world` MCP） | [`docs/architecture.zh-CN.md`](./docs/architecture.zh-CN.md) | [`docs/architecture.md`](./docs/architecture.md) |

---

## 致谢与许可协议

- **作者**：[@KCFindstr](https://github.com/KCFindstr)（[项目仓库](https://github.com/KCFindstr/agent-connect) | [反馈问题](https://github.com/KCFindstr/agent-connect/issues)）
- **源代码许可**：[MIT License](./LICENSE)
- **内置美术包许可**：`CC BY-NC-SA 4.0`（完整素材溯源清单与边界详见 [`NOTICE.md`](./NOTICE.md)）
- **角色设计致谢**：默认伙伴 AI 拟人化原案画师 **[ZipZipPipe](https://space.bilibili.com/4168597)**（Bilibili UID `4168597`）；Q 版角色骨骼立绘与头像参考改编自 `lokicorvus` 的 **[CrossPet](https://github.com/lokicorvus/crosspet)**（`CC BY-NC-SA 4.0`）。
- **免责声明**：本项目为非官方开源社区项目，与 Anthropic、OpenAI 或 Google 无官方关联。
