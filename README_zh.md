# Agent Connect! Re: Code

[English](./README.md) | **简体中文**

[![源代码许可：MIT](https://img.shields.io/badge/Code-MIT-blue.svg)](./LICENSE)
[![美术包许可：CC BY-NC-SA 4.0](https://img.shields.io/badge/Art%20Packs-CC%20BY--NC--SA%204.0-gold.svg)](./NOTICE.md)
[![技术栈：Rust + Tauri v2 + React + Three.js](https://img.shields.io/badge/Stack-Rust%20%7C%20Tauri%20v2%20%7C%20React%20%7C%20Three.js-teal.svg)](#公会档案馆文档导航)

> *「欢迎回来，公会会长！今天的委托板已经挂满新任务，茶水刚泡好，大家也都就位了哦！」*

别再对着七八个黑漆漆的终端标签来回切屏了！推开这扇门，把你电脑里原本各敲各的 **Claude Code**、**Codex** 和 **Antigravity（`agy`）/ ACP** 编程 CLI 请进同一间 3D **公会小屋**。在这里，她们是性格各异的 AI 娘伙伴：各自守在书桌前写代码、在公会白板上接单汇报、互相发起 Code Review，还会召唤迷你 Q 版子代理分头侦察与跑测试。而支撑整座小屋安稳运转的，是一颗全本地优先的纯 Rust 守护进程心脏。

> [!WARNING]
> **不稳定 Alpha 阶段提示**：Agent Connect! Re: Code 目前仍处于早期不稳定 Alpha 版本，界面、功能与驱动协议仍在快速迭代。非常欢迎下载试玩与提交 Issue，但请勿将其用于关键或生产环境工作流。

![暖阳奇幻公会小屋：午后阳光洒进窗台，AI 娘小队在各自的工位前并肩赶工](./docs/images/zh-theme-fantasy.png)

> **100% 本地优先，拒绝云端中转**：每一位 AI 娘都直接驱动你本机已安装并登录个人账户的官方编程 CLI。你的代码、聊天记录与凭据永远留在本地，绝不上传至任何第三方云服务。

---

## 第一章：今日出勤的公会小队

在公会小屋里，每一个 Git 仓库或文件夹都是一块专属的 **项目地毯**。坐上地毯、接下委托的，是来自不同模型家族的 AI 娘伙伴们：

- **Claude（暖橘系圣女）**
  > *「愿清晰与秩序护佑这次重构。在动笔之前，让我先为架构和边界条件祈福并逐一查验吧。」*
  温柔而沉稳的架构守护者，擅长深度代码审阅与安全把关，支持原生文件检查点回滚与会话撤回，是小队里最令人安心的治愈系后盾。
- **GPT / Codex（银白龙娘验证官）**
  > *「把构建和单测交给我吧。沙盒里跑不过的补丁，可过不了我这一关。」*
  硬核构建与测试主力，配备细粒度沙盒审批与可直接对话的协作子代理线程，专治各种棘手疑难杂症。
- **Gemini / Antigravity（`agy`，星芒异瞳猫娘）**
  > *「超长日志？UI 截图？哇哦，全都交给我！尾巴竖起来加速开工啦！」*
  天生多模态高能选手，擅长图文排障、前端精修与可随时唤醒复用的异步子代理。
- **迷你子代理出勤中！**
  每当队长把翻代码、查日志或写测试的支线任务派出去，迷你 Q 版小助手就会带着柔和的入场动效「砰」地出现在房间里！点开她的独立对话流，能实时看到队长下达的任务指令、思考过程和每一步工具调用；干完活后她不会凭空蒸发，而是乖乖趴下进入睡觉待命状态（头顶冒着 `Zzz`），随时等下一条私信唤醒，直到被显式解散才挥手退场。

---

## 第二章：一间小屋，三种次元

心情换了，小屋当然也要跟着换装！内置 **三套完整的 3D 场景美术包与界面皮肤**，配合「晨光明媚」「蜂蜜午后」「灯笼夜晚」或跟随现实时间的自动光影，从阳光普照的奇幻公会、清爽通透的现代工作室，一路切换到霓虹闪烁的深夜赛博阁楼：

| 现代工作室（Modern Studio） | 赛博霓虹阁楼（Cyberpunk Loft） |
| :---: | :---: |
| ![现代工作室公会小屋：落地窗外的晴空、咖啡吧台与猫爬架](./docs/images/zh-guildhouse-overview.png) | ![赛博霓虹阁楼公会小屋：深夜霓虹灯带与全息工位](./docs/images/zh-theme-cyberpunk.png) |

---

## 第三章：在公会里接下一张「大委托」的一天

### Scene 01：白板挂单，全员集合！
打开三栏式 **公会白板**，把今天要修的 Bug 和新需求写成任务卡：支持多选状态筛选（待办 / 进行中 / 审核中 / 受阻 / 已完成）、批量指派和编辑时直接嵌入预览卡附件。左侧通讯频道实时滚动伙伴们的 `[Guild]` 讨论，并自动镜像 Codex 计划与 Claude `TodoWrite` 待办；右侧 **置顶产物** 则能在隔离沙盒（桌面端走专用只读 `acr-artifact://` 协议）里直接交互预览 HTML 报告、架构图与数据图表，一键切换「渲染预览 / 源代码」。

![公会白板三栏视图：左侧通讯频道、中间多选任务清单、右侧沙盒 HTML 产物预览](./docs/images/zh-artifact-preview.png)

### Scene 02：多分栏并肩赶工，互相发起 Code Review
按 `Ctrl/Cmd+B` 或点击任意 AI 娘，即可在 3D 房间旁停靠展开 **公会工作台**，也可以一键全屏拆成最多 **4 列可调宽分栏**（切标签自动记住滚动位置，关标签按最近访问顺序智能回退）：

- **告别天书 JSON 的语义命令胶囊**：后端按 CLI / 厂商分别解析工具调用，把长串原始 JSON 收纳成清爽紧凑的文件读取、代码编辑、终端命令、检索与 MCP 胶囊，同时保留一键「查看原始 JSON」开关。
- **看得见的伙伴悄悄话与实时进度条**：输入框上方实时镜像 CLI 任务清单；AI 娘们互相 `ask` / `handoff` 时，时间线以清晰的「发给 @伙伴 / 来自 @伙伴」双向卡片呈现，绝不刷屏重复的工具噪音。
- **精准到行与像素的交互审阅**：在 **更改与产物** 中查看逐轮或未提交 Diff，直接在代码行号槽（区分旧版/新版）或图片预览上拉框批注，再点一下 **请求伙伴审阅**，就能让另一位 AI 娘过来交叉把关！

![多分栏公会工作台：实时任务进度、伙伴双向消息与带行号差异批注](./docs/images/zh-workbench-review.png)

### Scene 03：任务达成！摸头奖励，亲手装修秘密基地
委托验收通过，别忘了去 **奖励** 页给辛苦赶工的 AI 娘喂点心或摸摸头，攒下属于你们的公会金币和生涯战绩！随时按 `Ctrl/Cmd+Shift+B` 进入 **建造模式**，从编程书桌、绘画角、研究角、任务铃、咖啡茶点吧台、沙发、猫爬架到绿植和项目地毯，在最多 4,096 格地板上随心摆放、按 `R` 四向旋转，套用精选布局或导入导出 JSON 分享你的专属公会小屋。

![建造模式：自由挑选家具与地毯，打造专属 3D 编程秘密基地](./docs/images/zh-build-mode.png)

---

## 冒险者守则：可爱归可爱，安全边界绝不妥协

别被软萌的画风骗了，这间小屋的底层是由纯 Rust 打造的铁壁防线：

- **默认未信任的工作区隔离**：每个新绑定的代码仓库默认锁定为未信任的「手动审批」模式，自动隔离项目级 Hook、MCP 与自定义权限文件（你本人的用户级全局配置完全不受影响）。审查通过并信任文件夹后，再在六标签 **项目展厅** 按需解锁「工作区自动」「智能审批」或单代理「完全控制」，并可随时开启独立 **Git Worktree** 并行开发。
- **底部队伍条 5h / 7d 剩余额度环**：头像外圈直接显示 5 小时与 7 天额度窗口中的较低剩余比例，悬停即可弹出与场景风格统一的视觉信息卡（含模型、实时状态与精确到 2 位小数的剩余额度）。
- **定时自主巡检与自由人设**：支持内置或自定义周期的定时唤醒，也支持为每位 AI 娘定制称呼、口癖与表达风格；但人设只是语气外衣，**绝不会**放松任何一条权限校验或审批拦截。
- **可选远程随行与远程电脑**：默认关闭。开启后可通过局域网或自建 HTTPS 反向代理连接，使用 Argon2id 哈希口令（至少 8 位数字字母混合）登录，支持「保持登录状态」勾选与亮暗主题同样清晰的高对比度常驻二维码（一键切换手机轻量 **口袋随行** 与完整桌面体验的 **远程电脑**）；远程电脑查看工作区外宿主机文件时受规范路径敏感目录黑名单严格保护。亦支持无桌面服务器的 `acr-daemon` + `acr companion` 模式。
- **原生应用内签名自动更新**：通过 Tauri 原生更新组件校验 GitHub Releases 上的 `latest.json` 与 `minisign` 签名，支持后台自动下载，并在安装重启前安全落盘 SQLite WAL 与守护进程状态。

想了解每一处机关与玩法？请翻阅完整的 **[用户指南](./docs/user-guide.zh-CN.md)**！

---

## 入驻指南（Quick Start）

### 方式一：直接下载预编译安装包

1. 前往 **[GitHub Releases](https://github.com/KCFindstr/agent-connect/releases)** 下载对应系统（Windows、macOS 或 Linux）的最新安装包（附 `SHA256SUMS.txt` 校验文件）。
2. 启动 **Agent Connect! Re: Code**，跟随 **设置向导** 检测本机 CLI、绑定第一个项目目录、迎接你的 AI 娘小队并发送第一条测试消息！

### 方式二：从源码搭建小屋

环境准备：**Rust**（stable）、**Node.js 22+**、**pnpm 12+** 及平台 Tauri v2 依赖（详见 [开发者指南](./docs/dev-guide.zh-CN.md#1-环境准备)）。

```bash
git clone https://github.com/KCFindstr/agent-connect.git
cd agent-connect
pnpm install
pnpm dev
```

`pnpm dev` 会自动在 `http://localhost:1420` 启动 Vite 前端、编译本地 `acr` CLI 侧车与桌面程序，并打开内嵌 Rust 守护进程的 Tauri 窗口。想先不装 CLI、直接在浏览器里逛一圈 3D 公会小屋？运行 `pnpm dev:web` 即可进入内置 **演示沙盒**！

---

## 可招募的 CLI 伙伴一览

在终端安装并登录至少一个官方 CLI，然后打开 **设置 -> 工具与信任** 点击「重新检查」即可报到：

| 伙伴运行框架 | 官方文档 / 安装 | 终端登录命令 | 已测 / 最低版本 | 招牌技能 |
| :--- | :--- | :--- | :--- | :--- |
| **Claude Code** | [Claude Code](https://code.claude.com/docs) | `claude auth login` | `2.1.346`（最低 `2.1.340`） | 轮次中实时引导（Steer）、技能、Plan 模式、会话撤回与原生文件检查点回滚 |
| **Codex** | [OpenAI Codex CLI](https://github.com/openai/codex) | `codex login` | `0.177.1`（最低 `0.167.0`） | 轮次中实时引导（Steer）、技能、Plan 模式、会话撤回、细粒度沙盒审批与协作子代理直连 |
| **Antigravity（`agy`）** | [Antigravity CLI](https://www.antigravity.google/docs) | `agy acp --login` | `1.5.30`（最低 `1.5.26`） | 基于 ACP（`agy acp --stdio`），支持轮次中实时引导（Steer）、睡觉待命可复用子代理与逐轮差异 |

- **共享目录 vs 独立 Worktree**：默认共享你绑定的项目文件夹，改动会即时出现在你的编辑器里；多人并行怕冲突？在 **项目展厅 -> 工作区与 Git** 一键开启 **使用 Worktree**！
- **常用咒语（快捷键）**：`Ctrl/Cmd+K` 呼出 **命令面板**、`Ctrl/Cmd+B` 展开 **公会工作台**、`Ctrl/Cmd+Shift+B` 切换 **建造模式**、`Ctrl/Cmd+Shift+F` 全文检索历史、`H` 进入 **沉浸模式**（更多绑定见 **设置 -> 快捷键**）。

---

## 公会档案馆（文档导航）

| 文档 | 简体中文 | English |
| :--- | :--- | :--- |
| **用户指南**（全功能工作流、Worktree、审批、产物、建造模式、自动更新、远程访问） | [`docs/user-guide.zh-CN.md`](./docs/user-guide.zh-CN.md) | [`docs/user-guide.md`](./docs/user-guide.md) |
| **开发者指南**（环境配置、开发测试命令、桌面打包、CI 发布、i18n 与安全红线） | [`docs/dev-guide.zh-CN.md`](./docs/dev-guide.zh-CN.md) | [`docs/dev-guide.md`](./docs/dev-guide.md) |
| **系统架构与驱动协议**（守护进程、五轴状态机、通信约定、原生审批映射、驱动协议、`acr_world` MCP） | [`docs/architecture.zh-CN.md`](./docs/architecture.zh-CN.md) | [`docs/architecture.md`](./docs/architecture.md) |

---

## 致谢与许可协议

- **作者**：[@KCFindstr](https://github.com/KCFindstr)（[项目仓库](https://github.com/KCFindstr/agent-connect) | [提交 Issue](https://github.com/KCFindstr/agent-connect/issues)）
- **源代码许可**：[MIT License](./LICENSE)
- **内置美术包许可**：`CC BY-NC-SA 4.0`（完整素材溯源清单与使用边界见 [`NOTICE.md`](./NOTICE.md)）
- **角色设计致谢**：默认 AI 娘拟人化原案画师 **[ZipZipPipe](https://space.bilibili.com/4168597)**（Bilibili UID `4168597`）；Q 版角色骨骼立绘与头像参考改编自 `lokicorvus` 的 **[CrossPet](https://github.com/lokicorvus/crosspet)**（`CC BY-NC-SA 4.0`）。
- **免责声明**：本项目为非官方开源社区项目，与 Anthropic、OpenAI 或 Google 无官方关联。
