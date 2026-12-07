# Agent Connect! Re: Code

[English](./README.md) | **简体中文**

[![源代码许可：MIT](https://img.shields.io/badge/Code-MIT-blue.svg)](./LICENSE)
[![美术包许可：CC BY-NC-SA 4.0](https://img.shields.io/badge/Art%20Packs-CC%20BY--NC--SA%204.0-gold.svg)](./NOTICE.md)
[![技术栈：Rust + Tauri v2 + React + Three.js](https://img.shields.io/badge/Stack-Rust%20%7C%20Tauri%20v2%20%7C%20React%20%7C%20Three.js-teal.svg)](#文档导航)

让 **Claude Code**、**Codex** 与 **Antigravity（`agy`）/ ACP** 编程伙伴并肩协作的跨平台桌面 **公会小屋**。由纯 Rust 本地守护进程、隔离的 Git Worktree、内联审批卡片与 Three.js 实时 3D 房间驱动。

![Agent Connect! Re: Code 公会小屋总览](./docs/images/zh-guildhouse-overview.png)

> 每位代理都直接运行在你本机已安装并登录个人账户的编程 CLI 上。Agent Connect! Re: Code 不会将你的代码或对话上传至任何第三方云服务。

---

## 核心特性一览

### 实时交互 3D 公会小屋

将不同代码仓库布置为带专属地毯的 **项目小队**，在 3D 房间里直观观察伙伴们在编程书桌、公会白板与休闲区之间走动协作，随时掌握实时状态、对话气泡、上下文占用与账户额度窗口。

- **三套主题与场景包**：「现代工作室」、「暖阳奇幻公会」与「赛博霓虹阁楼」，搭配晨光明媚、蜂蜜午后、灯笼夜晚以及随时间自动切换的光照氛围。
- **底部队伍条与快速对话（`/`）**：通过 `Ctrl/Cmd+1-9` 秒切伙伴，使用 `@提及` 或打开 **项目对话** 发起多代理讨论。
- **沉浸模式（`H`）**：一键隐藏 HUD 界面，专心欣赏公会小屋，同时保留待审批提醒。

### 伙伴详情、分栏对话与内联审批

点击任意伙伴即可打开可调宽度的 **伙伴详情** 侧边抽屉；点击「铺满窗口」即可进入双栏 **分栏视图**，在左侧对话流与右侧功能标签页（「概览」、「子代理」、「更改与产物」、「奖励」）之间自由拖动分隔条调整并记忆比例。

![伙伴详情分栏视图：对话、审批卡片与更改审查](./docs/images/zh-inspector-split.png)

- **内联审批与安全门禁**：在对话时间线内直接审查完整命令与文件改动（长命令强制滚动到底部后才可批准），并支持多问题交互问答卡片。
- **按轮次审查差异与撤回**：按轮次或未提交工作区逐文件查看代码 Diff，支持会话撤回以及原生文件检查点回滚。
- **工作区信任与审批模式**：每个新仓库默认处于未信任的「手动审批」模式。审查项目内的 Hook、MCP 服务器与指令文件后，可解锁「工作区自动」、「智能审批」或单代理「完全控制」，也支持为项目设定统一默认审批模式。

### 丰富的产物预览与一键全屏

伙伴可将仓库文件或生成产物置顶到 **公会白板**，你可以在白板或伙伴详情的「更改与产物」标签页中随时预览。

![内联与一键全屏产物预览](./docs/images/zh-artifact-preview.png)

- 支持 **Markdown**、**代码与纯文本**、**图片**、**视频**、**音频**，以及受严格沙盒隔离的 **HTML 交互预览**（`sandbox="allow-scripts"`、`referrerPolicy="no-referrer"`、内嵌纵深 CSP，并支持「渲染预览 / 源代码」切换）。
- 公会白板与伙伴详情共用统一产物卡片，支持预览的所有产物均提供 **一键全屏** 按钮。

### 建造模式与房间布置

按下 `Ctrl/Cmd+Shift+B` 进入 **建造模式**，自由打造你的专属公会小屋：摆放编程书桌、浏览器工作台、绘画角、研究角、公会白板、任务铃、项目地毯及各类休闲装饰。

![建造模式：家具图鉴与房间布置](./docs/images/zh-build-mode.png)

- 支持旋转与翻转家具（`R`）、刷涂地板砖、将房间地板扩建或缩小至最多 4,096 格、一键套用精选 **房间预设**，并支持 JSON 布局导出/导入及完整的 **撤销 / 重做**（`Ctrl/Cmd+Z`、`Ctrl/Cmd+Y`）。

### 窗口控制、外观设置与应用内更新

按 `Ctrl/Cmd+,` 打开 **公会小屋设置**，灵活定制桌面体验：

![公会小屋设置：主题、图形性能与窗口控制](./docs/images/zh-settings-appearance.png)

- **窗口与显示设置**：支持在安全最小尺寸（`960x600`，多屏适配并跨重启记忆位置与大小）以上自由缩放桌面窗口、通过快捷键（`F11` / `Ctrl+Cmd+F`）或在 **设置 -> 外观与音效 -> 窗口** 切换 **全屏显示**、全局缩放界面（`80%` 至 `150%`），并提供高画质 / 均衡 / GPU 节能三档帧率策略。
- **音效与后台通知**：内置主题匹配的环境氛围音、分事件提示音、窗口后台桌面通知，以及 Windows 接通电源时工作期间防休眠。
- **自动更新检查**：桌面应用启动时自动检查 GitHub Releases 是否有新版本（可在设置开关），并在顶部工具栏显示可点击的更新提示胶囊，直达 **设置 -> 关于** 查看更新说明、手动检查并打开经校验的 GitHub Release 下载链接（每次发布均附带 `SHA256SUMS.txt` 用于校验安装包完整性）。

![公会小屋设置：关于、构建信息与更新检查](./docs/images/zh-settings-about.png)

### 可选远程随行

离开电脑时，也能在手机浏览器上查看伙伴进度、处理审批、发送提示词，或一键停止代理协作链。

- **默认关闭**（安全失效关闭）：仅当你主动开启 **局域网（HTTPS）**、**Tailscale（HTTPS）** 或受 Cloudflare Access 保护的 **Cloudflare 命名隧道** 时才会监听。
- 全程由 **Argon2id 口令**、限时 **二维码 + 6 位配对码**、分级 **远程审批策略**（「仅可查看与停止」、「仅限低、中风险」或「全部允许」）及单设备即时撤销机制保护。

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
- 同一项目加入更多并行代理时，守护进程会自动在 `<data-dir>/worktrees/` 下为其创建 `acr/<seat>` 分支的独立 **Worktree**，互不覆盖未提交改动。
- 非 Git 文件夹或带有特殊配置的仓库会自动按队列依次执行，确保写入安全。

---

## 常用快捷键

随时按下 `Ctrl/Cmd+K` 打开 **命令面板**，或在 **设置 -> 快捷键** 中查看完整列表。

| 生效范围 | 功能 | 快捷键（Windows/Linux / macOS） |
| :--- | :--- | :--- |
| **任意位置** | 打开命令面板 | `Ctrl+K` / `Cmd+K`（或 `Ctrl/Cmd+Shift+P`、`F1`） |
| **任意位置** | 搜索历史记录 | `Ctrl+Shift+F` / `Cmd+Shift+F`（或 `Ctrl/Cmd+F`） |
| **任意位置** | 打开设置 | `Ctrl+,` / `Cmd+,` |
| **任意位置** | 显示或隐藏伙伴详情 | `Ctrl+B` / `Cmd+B` |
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
