# Agent Connect! Re: Code

[English](./README.md) | **简体中文**

[![源代码许可：MIT](https://img.shields.io/badge/Code-MIT-blue.svg)](./LICENSE)
[![美术包许可：CC BY-NC-SA 4.0](https://img.shields.io/badge/Art%20Packs-CC%20BY--NC--SA%204.0-gold.svg)](./NOTICE.md)
[![技术栈：Rust + Tauri v2 + React + Three.js](https://img.shields.io/badge/Stack-Rust%20%7C%20Tauri%20v2%20%7C%20React%20%7C%20Three.js-teal.svg)](#文档导航)

让 **Claude Code**、**Codex** 与 **Antigravity（`agy`）/ ACP** 编程伙伴并肩协作的跨平台桌面 **公会小屋**。由纯 Rust 本地守护进程、隔离的 Git Worktree、内联审批卡片与 Three.js 实时 3D 房间驱动。

> [!WARNING]
> **不稳定 Alpha 版本提示**：Agent Connect! Re: Code 目前仍处于早期不稳定 Alpha 阶段。欢迎下载测试并反馈问题，但请避免将其用于重要或生产环境工作流。

![Agent Connect! Re: Code 公会小屋总览](./docs/images/zh-guildhouse-overview.png)

> 每位代理都直接运行在你本机已安装并登录个人账户的编程 CLI 上。Agent Connect! Re: Code 不会将你的代码或对话上传至任何第三方云服务。

---

## 核心特性一览

### 实时交互 3D 公会小屋

将不同代码仓库布置为带专属地毯的 **项目小队**，在 3D 房间里直观观察伙伴们在编程书桌、公会白板与休闲区之间走动协作，随时掌握实时状态、对话气泡、上下文占用与账户额度窗口。

- **三套主题与场景包**：「现代工作室」、「暖阳奇幻公会」与「赛博霓虹阁楼」，搭配晨光明媚、蜂蜜午后、灯笼夜晚以及随时间自动切换的光照氛围。
- **底部队伍条与快速对话（`/`）**：通过 `Ctrl/Cmd+1-9` 秒切伙伴，使用 `@提及` 或打开 **项目对话** 发起多代理讨论。
- **沉浸模式（`H`）**：一键隐藏 HUD 界面，专心欣赏公会小屋，同时保留待审批提醒。

### 多标签工作台、多分栏与内联审批

点击任意伙伴（或在 3D 房间中右键角色直达指定面板）即可在右侧展开停靠式 **工作台**，也可一键全屏并拆分为最多 **4 列可调宽分栏**，右侧常驻精简的 **活动栏**。

![公会工作台分栏视图：对话、内联审批与代码更改](./docs/images/zh-inspector-split.png)

- **多标签自由编排**：并排打开多位伙伴对话、**项目对话**、**公会白板**、**公会动态** 与 **文件 / 产物查看器**。右键标签可 **复制标签页**、**向右拆分**，也可拖拽跨栏排列；可在 **设置 -> 外观与音效** 中自定义点击角色默认打开的视图。
- **单行顶部切换与实时调节**：在紧凑的单行标题栏内一键切换「对话」、「概览」、「子代理」、「更改与产物」与「奖励」，并在输入框底部随时切换模型、推理强度与审批模式。
- **内联审批**：在对话时间线内直接审查完整命令与文件改动，并支持多问题交互问答卡片。
- **按轮次审查差异与撤回**：按轮次或未提交工作区逐文件查看代码 Diff，支持一键 **请求伙伴审阅**、会话撤回以及原生文件检查点回滚。

### 富文本输出、实时任务清单与代码/差异审阅

直观追踪每位伙伴的执行计划，并直接在代码差异、源文件或图片上添加精准审阅意见，批量发送给项目中的任意伙伴。

![实时任务清单、伙伴互传消息与差异行级审阅](./docs/images/zh-workbench-review.png)

- **实时 CLI 任务清单**：当 Claude Code、Codex 或 ACP 伙伴上报计划或待办更新时，输入框上方会展示可展开的实时任务进度条，清晰区分已完成、进行中与待处理步骤。
- **带方向指示的伙伴消息**：代理间互传消息提供清晰的「发给 @伙伴」与「来自 @伙伴」双向卡片，并与工具调用、带行号代码块及 Diff 无缝衔接。
- **无痕内嵌 HTML 与富文本**：代理输出 `html-artifact` 代码块时可直接无边框融入对话正文流（悬停即可在独立标签打开或置顶到白板），同时支持代码高亮、可点击的工作区文件链接与 `#`/`@` 产物提及。
- **行级、差异与图片框选审阅**：点击或拖选 Diff 行号槽（完整保留旧版与新版行号）、划词批注或框选图片区域。审阅意见按文件聚合为可展开草稿胶囊，超长审阅支持「先发前一批」分批提交，桌面端还提供 **使用默认应用打开** 与 **在文件夹中显示**。

### 公会白板与置顶产物预览

在停靠侧栏或全屏三栏工作台标签页中打开项目 **公会白板**，一屏聚合 **通讯频道**（含代理原生计划只读镜像）、**任务清单** 与 **置顶产物**。

![公会白板三栏视图与沙盒 HTML 产物预览](./docs/images/zh-artifact-preview.png)

- 支持 **Markdown**、**代码与纯文本**、**图片**、**视频**、**音频**，以及受严格沙盒隔离的 **HTML 交互预览**（`sandbox="allow-scripts"`、`referrerPolicy="no-referrer"`、内嵌纵深 CSP，并支持「渲染预览 / 源代码」切换）。
- 每张产物卡片均支持内联预览、**一键全屏**、**@ 在对话中提及**，以及在独立的 **产物查看器** 标签页中打开审查。

### 六标签项目设置（项目展厅）

在统一的 **项目展厅** 弹窗中集中管理每个代码仓库的身份标识、Git Worktree、工作区信任、协作指令与运行框架。

![项目展厅：六标签项目设置总览](./docs/images/zh-project-settings.png)

- **工作区与 Git**：配置仓库绑定路径、Worktree 基准分支、分支前缀、移除时自动清理以及一键清理过期 Worktree。
- **权限与防护**：每个新仓库默认处于未信任的「手动审批」模式。审查项目内的 Hook、MCP 服务器与指令文件后，可解锁「工作区自动」、「智能审批」或单代理「完全控制」，并为新加入的伙伴设定项目默认自主权限。
- **协作与自动化**：用 Markdown 编写项目 **自定义指令**、指派 **项目总管** 承接 **项目对话** 路由、调整协作集结策略，或在 **危险操作** 中对不活跃项目进行 **封存 / 恢复**。

### 建造模式与房间布置

按下 `Ctrl/Cmd+Shift+B` 进入 **建造模式**，自由打造你的专属公会小屋：摆放编程书桌、浏览器工作台、绘画角、研究角、公会白板、任务铃、项目地毯及各类休闲装饰。

![建造模式：家具图鉴与房间布置](./docs/images/zh-build-mode.png)

- 支持旋转与翻转家具（`R`）、刷涂地板砖、将房间地板扩建或缩小至最多 4,096 格、一键套用精选 **房间预设**，并支持 JSON 布局导出/导入及完整的 **撤销 / 重做**（`Ctrl/Cmd+Z`、`Ctrl/Cmd+Y`）。

### 窗口控制、外观设置与应用内更新

按 `Ctrl/Cmd+,` 打开 **公会小屋设置**，灵活定制桌面体验：

![公会小屋设置：主题、图形性能与窗口控制](./docs/images/zh-settings-appearance.png)

- **窗口与显示设置**：支持在安全最小尺寸（`960x600`，多屏适配并跨重启记忆位置与大小）以上自由缩放桌面窗口、通过快捷键（`F11` / `Ctrl+Cmd+F`）或在 **设置 -> 外观与音效 -> 窗口** 切换 **全屏显示**、全局缩放界面（`80%` 至 `150%`）、设置点击角色默认打开的视图，并提供高画质 / 均衡 / GPU 节能三档帧率策略。
- **音效与后台通知**：内置主题匹配的环境氛围音、分事件提示音、窗口后台桌面通知，以及 Windows 接通电源时工作期间防休眠。
- **自动更新检查**：桌面应用启动时自动检查 GitHub Releases 是否有新版本（可在设置开关），并在顶部工具栏显示可点击的更新提示胶囊，直达 **设置 -> 关于** 查看更新说明、手动检查并打开经校验的 GitHub Release 下载链接（每次发布均附带 `SHA256SUMS.txt` 用于校验安装包完整性）。

![公会小屋设置：关于、构建信息与更新检查](./docs/images/zh-settings-about.png)

### 可选远程随行

离开电脑时，也能在手机浏览器上查看伙伴进度、处理审批、发送提示词，或一键停止代理协作链。

- **默认关闭。** 开启后可通过局域网使用 HTTP 连接（自动检测局域网私有 IPv4，从 `41732` 起自动分配可用端口，支持自定义地址或自建 HTTPS 代理/隧道，设置内提供一键 **立即重启**）。
- 全程由 **Argon2id 口令**、限时 **二维码 + 6 位配对码**、浏览器刷新自动恢复会话、分级 **远程审批策略**（「仅可查看与停止」、「仅限低、中风险」或「全部允许」）以及手机与桌面双端 **退出登录** / 服务端即时撤销保护。

---

## 快速开始

### 方式一：下载预编译桌面安装包

1. 前往 **[GitHub Releases](https://github.com/KCFindstr/agent-connect/releases)** 下载对应系统（Windows、macOS 或 Linux）的最新安装包。
2. 启动 **Agent Connect! Re: Code**。
3. 跟随约 3 分钟的 **设置向导** 检查已安装的编程 CLI、绑定项目文件夹、配置伙伴与人设，并发送首条测试提示词。

### 方式二：从源码运行

环境要求：**Rust**（stable 工具链）、**Node.js 22+**、**pnpm 12+** 及对应系统的 Tauri v2 编译依赖（详见 [开发者指南](./docs/dev-guide.zh-CN.md#1-环境准备)）。

```bash
git clone https://github.com/KCFindstr/agent-connect.git
cd agent-connect
pnpm install
pnpm dev
```

`pnpm dev` 会自动在 `http://localhost:1420` 启动 Vite 前端、编译本地 `acr` CLI 侧车程序，并启动内嵌 Rust 守护进程的 Tauri 桌面应用。

> 只想先在浏览器里体验界面、不启动 Rust 守护进程？运行 `pnpm dev:web` 后访问 `http://localhost:1420` 即可进入内置的 **演示沙盒**（所有数据仅在本地浏览器模拟）。

---

## 连接你的编程 CLI

Agent Connect! Re: Code 通过本机已安装的官方编程 CLI 与你自己的账号工作。请先安装至少一个 CLI 并在终端完成登录，随后在 **设置 -> 工具与信任**（或设置向导）中点击「重新检查」：

| 编程运行框架 | 官方文档 / 安装 | 终端登录命令 | 特性说明 |
| :--- | :--- | :--- | :--- |
| **Claude Code** | [Claude Code](https://code.claude.com/docs) | `claude auth login` | 支持技能、Plan 规划模式、会话撤回与原生文件检查点回滚 |
| **Codex** | [OpenAI Codex CLI](https://github.com/openai/codex) | `codex login` | 支持技能、Plan 规划模式、会话撤回、细粒度沙盒审批与协作子代理直连对话 |
| **Antigravity（`agy`）** | [Antigravity CLI](https://www.antigravity.google/docs) | `agy acp --login` | 通过 ACP（`agy acp --stdio`）接入，支持轮次中实时引导与逐轮变更记录 |

### 独立工作区与 Git Worktree

- 项目内只有一位代理工作时，直接使用项目仓库目录。
- 同一项目加入更多并行代理时，守护进程会自动在 `<data-dir>/worktrees/` 下为其创建独立 **Worktree**（可在 **项目展厅 -> 工作区与 Git** 自定义基准分支与前缀，默认 `acr/<seat>`），互不覆盖未提交改动。
- 非 Git 文件夹或带有特殊配置的仓库会自动按队列依次执行，确保写入安全。

---

## 常用快捷键

随时按下 `Ctrl/Cmd+K` 打开 **命令面板**，或在 **设置 -> 快捷键** 中查看完整列表。

| 生效范围 | 功能 | 快捷键（Windows/Linux / macOS） |
| :--- | :--- | :--- |
| **任意位置** | 打开命令面板 | `Ctrl+K` / `Cmd+K`（或 `Ctrl/Cmd+Shift+P`、`F1`） |
| **任意位置** | 搜索历史记录 | `Ctrl+Shift+F` / `Cmd+Shift+F`（或 `Ctrl/Cmd+F`） |
| **任意位置** | 打开设置 | `Ctrl+,` / `Cmd+,` |
| **任意位置** | 显示或隐藏工作台 / 伙伴详情 | `Ctrl+B` / `Cmd+B` |
| **任意位置** | 切换第 1 至 9 位伙伴 | `Ctrl+1..9` / `Cmd+1..9` |
| **任意位置** | 显示或隐藏公会动态 | `Ctrl+J` / `Cmd+J` |
| **任意位置** | 显示或隐藏快速对话 | ``Ctrl+` `` / ``Cmd+` `` |
| **任意位置** | 进入或退出建造模式 | `Ctrl+Shift+B` / `Cmd+Shift+B` |
| **任意位置** | 缩放界面 / 恢复默认 | `Ctrl+=` / `Ctrl+-` / `Ctrl+0`（macOS 为 `Cmd`） |
| **任意位置** | 切换全屏显示（桌面端） | `F11` / `Ctrl+Cmd+F` |
| **公会小屋中** | 打开快速对话 | `/` |
| **公会小屋中** | 切换沉浸模式（隐藏 HUD） | `H`（按 `Esc` 退出） |
| **公会小屋中** | 平移 / 缩放 / 拖曳视角 | `WASD` 或方向键 / `+` `-` / 按住 `Space` |
| **建造模式** | 旋转 / 撤销 / 重做 / 取消 | `R` / `Ctrl+Z` / `Ctrl+Y`（`Ctrl+Shift+Z`）/ `Esc` |
| **输入消息时** | 发送 / 换行 | `Enter` / `Shift+Enter`（可在设置中切换） |

---

## 文档导航

| 文档 | 简体中文 | English |
| :--- | :--- | :--- |
| **用户指南**（完整工作流、Worktree、审批模式、产物预览、布局与窗口设置、远程随行、故障排查） | [`docs/user-guide.zh-CN.md`](./docs/user-guide.zh-CN.md) | [`docs/user-guide.md`](./docs/user-guide.md) |
| **开发者指南**（环境配置、常用命令、测试、桌面打包、GitHub Actions 发布流程、i18n 与安全规范） | [`docs/dev-guide.zh-CN.md`](./docs/dev-guide.zh-CN.md) | [`docs/dev-guide.md`](./docs/dev-guide.md) |
| **系统架构与驱动协议**（守护进程、五轴状态机、Claude/Codex/ACP 协议、`acr_world` MCP 工具） | [`docs/architecture.zh-CN.md`](./docs/architecture.zh-CN.md) | [`docs/architecture.md`](./docs/architecture.md) |
| **接口契约与原生策略参考**（IPC、HTTP/WS、SQLite 架构与审批映射） | - | [`docs/contracts.md`](./docs/contracts.md) |

---

## 致谢与许可协议

- **作者**：[@KCFindstr](https://github.com/KCFindstr)（[项目仓库](https://github.com/KCFindstr/agent-connect) | [反馈问题](https://github.com/KCFindstr/agent-connect/issues)）
- **源代码许可**：[MIT License](./LICENSE)
- **内置美术包许可**：`CC BY-NC-SA 4.0`（完整素材溯源清单与边界详见 [`NOTICE.md`](./NOTICE.md)）
- **角色设计致谢**：
  - 默认伙伴（GPT、Claude、Gemini）AI 拟人化原案设计画师：**[ZipZipPipe](https://space.bilibili.com/4168597)**（Bilibili UID `4168597`）。
  - Q 版角色骨骼立绘与头像参考改编自 `lokicorvus` 的 **[CrossPet](https://github.com/lokicorvus/crosspet)**（`CC BY-NC-SA 4.0`）。
- **免责声明**：本项目为非官方开源社区项目，与 Anthropic、OpenAI 或 Google 无官方关联。
