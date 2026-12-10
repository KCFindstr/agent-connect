# 系统架构与驱动协议

[English](./architecture.md) | **简体中文** | [开发者指南](./dev-guide.zh-CN.md) | [接口契约参考](./contracts.md)

本文档介绍 **Agent Connect! Re: Code** 的整体分层架构，涵盖纯 Rust 核心守护进程、五轴运行时状态机、多 CLI 驱动协议、`acr_world` MCP 桥接、Tauri v2 桌面外壳以及 React + Three.js 3D 前端。

---

## 1. 整体系统架构

```text
+-----------------------------------------------------------------------+
|  桌面前端 (apps/web: React 19 + Zustand + Tailwind + Three.js)         |
|  - 3D 公会小屋渲染引擎（WebGL，模块化 WebP 场景美术包）                  |
|  - 伙伴详情、分栏对话、内联审批卡片、差异与产物预览                      |
+----------------------------------+------------------------------------+
                                   | 类型化 Tauri IPC（`invoke` / `acr://event`）
                                   v
+-----------------------------------------------------------------------+
|  Tauri v2 桌面外壳 (apps/desktop/src-tauri)                            |
|  - 自动生成命令级 ACL，严格限定仅授权给 `main` 主窗口                    |
|  - 系统托盘生命周期、窗口缩放与原生全屏、无特权隔离预览 WebView          |
+----------------------------------+------------------------------------+
                                   | 进程内 `DaemonHandle`
                                   v
+-----------------------------------------------------------------------+
|  纯 Rust 核心守护进程 (crates/acr-daemon + crates/acr-core)            |
|  - 单写入器 SQLite WAL（`guild.sqlite` 与同目录 `.lock` 锁文件）        |
|  - 五轴运行时状态机、幂等持久操作准入                                   |
|  - 统一调度器、Git Worktree 管理器、四套独立计量账本                    |
|  - 本地私有 IPC（Named Pipe / UDS）+ 可选 `axum` 远程随行服务          |
+-------------------+-----------------------------------+---------------+
                    |                                   |
   AgentDriver 接口 |                                   | 本地私有 IPC
                    v                                   v
+---------------------------------------+   +---------------------------+
|  运行框架驱动层 (crates/acr-drivers)   |   | `acr` CLI / MCP 侧车      |
|  - CodexDriver (`codex app-server`)   |   | (crates/acr-cli)          |
|  - ClaudeCodeDriver (`stream-json`)   |   | - `acr mcp serve`         |
|  - GenericAcpDriver (`agy`, `gemini`) |   | - `doctor`, `layout`,     |
|  - ByokApiDriver (安全失效关闭 API)    |   |   `world`, `board`, `stats`|
+---------------------------------------+   +---------------------------+
```

---

## 2. 核心守护进程与五轴状态机（`acr-core`、`acr-daemon`）

### 单写入器 SQLite WAL 存储

全部持久化状态保存在 `<data-dir>/guild.sqlite`（`SCHEMA_VERSION = 1`、`PRAGMA journal_mode = WAL`、`PRAGMA synchronous = FULL`、`PRAGMA foreign_keys = ON`）：

- **写入租约（Writer Lease）**：守护进程启动、离线 `acr doctor --checkpoint` 以及离线 `acr layout import` 均通过 `std::fs::File::try_lock()` 独占锁定同级 `.lock` 文件，防止并发写冲突。
- **单调递增 `daemon_epoch`**：每次守护进程启动递增。所有实时推送、审批与写操作均携带 `daemonEpoch`，彻底隔离重启前遗留的延迟回调或过期事件。
- **四套严格分离的计量账本**：
  1. `account_quotas` 与 `quota_history`：服务商回报的账户额度窗口（如 5 小时 / 7 天额度）。
  2. `usage_samples`：按轮次去重的 Token 与已上报 USD 费用增量（结合 `__watermark__` 累计水位基线）。
  3. `session_context_metrics`：按 `(daemon_epoch, conn_gen)` 隔离的实时上下文窗口占用。
  4. `reward_events`：禁止原地篡改的奖励表（由 `BEFORE UPDATE` 触发器保护，允许显式清理删除），驱动模型生涯统计。

### 五个正交运行时维度

每个伙伴席位的实时状态（`SeatRuntimeSnapshot`）由五个互不耦合的维度组成：

1. **传输与会话绑定**：由 `(connectionId, seatId, daemonEpoch, connGen, harnessSessionId)` 围栏隔离。
2. **操作槽位（Operation Slot）**：严格校验的有限状态机（`queued -> dispatching -> accepted -> terminal`，另含 `cancelling` 与 `indeterminate`）。守护进程崩溃恢复时将前序未决轮次标记为 `indeterminate`，绝不盲目重发。
3. **并发待处理审批与交互提问队列**：以 `(connection_id, native_request_id)` 唯一标识，独立追踪决策状态、投递状态与厂商确认状态；支持不透明选项 `offeredChoices[]`、超时过期以及密钥字段掩码。
4. **工作区写入锁（Workspace Writer Lease）**：绑定至 `holderConnectionId` 与 `processTreeId`；SQLite 触发器在 `process_tree_verified_dead = 0` 时拒绝释放租约。
5. **账户认证状态（`AuthState`）**：按 `(provider, account_id)` 追踪 `ok`、`expired`、`rate_limited` 与 `quota_exhausted`。

### 工作区与 Git Worktree 管理

- Git 仓库上的首位席位直接绑定主工作目录（在单个 SQLite 事务中原子预留）。
- 同一仓库加入更多代理时，守护进程自动在 `<data-dir>/worktrees/<repo-hash>/` 下基于 `acr/<seat>` 分支创建隔离 Worktree（每项目最多 16 个）。
- 所有内部 Git 命令均禁用 Hook、禁用 `fsmonitor`、禁用远程网络协议、设置 `GIT_LFS_SKIP_SMUDGE=1` 并附带超时限制。
- 非 Git 目录或包含不可安全拆分配置的仓库会自动进入持久化 FIFO 队列依次执行。

---

## 3. 运行框架驱动与通信协议（`crates/acr-drivers`）

所有编程 CLI / API 驱动统一实现 `AgentDriver` 接口，在启动进程前必须构造经校验的 `VerifiedLaunchPlan`，并通过两条独立通道输出 `FencedDriverEvent`：

- **控制通道（保证送达）**：会话绑定、审批请求、用户提问、轮次结束、认证与额度变化、错误。
- **增量通道（可合并且有界）**：流式文本与思考片段、进度更新，确保高频流输出不会饿死审批或中断指令。

### 3.1 Codex 驱动（`codex app-server`）

- **启动与传输**：直接启动原生 `codex` 可执行文件（绝不调用 `codex.cmd`），附带 `app-server --stdio -c thread_unload_delay_secs=0`，并在 Shell 环境变量策略中排除 `ACR_*`。传输格式为原始 stdio NDJSON（Codex 省略 `"jsonrpc"` 字段）。
- **异步多路复用循环**：由于 `codex app-server` 会在请求与响应之间主动推送通知（`account/updated`、`configWarning` 等），并使用独立自增整数 ID 发起 `ServerRequest` 审批，stdout 读取循环采用非阻塞分流，将通知副作用派发到独立 Tokio 任务避免死锁。
- **线程与轮次策略**：跟踪每线程写入锁及卸载完成事件（`thread/unsubscribe` -> `thread/closed`）。由于 `thread/resume` 不保留历史推理强度，每次 `turn/start` 均显式传入 `effort`、`approvalPolicy`、`approvalsReviewer`（`user` 或 `auto_review`）及 `sandboxPolicy`。
- **工作区信任与用户配置保留**：未信任席位传入 `-c projects={<cwd 及祖先>={trust_level="untrusted"}}`，阻止仓库级 `.codex/config.toml`、仓库 MCP 与仓库 Hook 加载，同时保留用户自身的全局 Hook、插件与 MCP 服务器。健康检查同时调用 `config/read`，确保界面显示的默认模型与推理强度与用户实际配置一致。
- **审批、子代理与撤回**：通过 `itemId` 将文件改动、命令执行与权限审批关联到缓存的 `ThreadItem`；追踪 `collabAgentToolCall` 子线程（`receiver_thread_ids`）以支持子代理直连引导与整条谱系中断；支持 `skills/list`、Plan 模式、`thread/revert` 会话撤回及只读用量/转录查询。

### 3.2 Claude Code 驱动（`stream-json`）

- **启动与传输**：直接启动原生 `claude` 可执行文件，使用 `-p --input-format stream-json --output-format stream-json --verbose --include-partial-messages --forward-subagent-text --replay-user-messages --permission-prompt-tool stdio`。
- **乱序控制协议**：通过 stdio 发送 `control_request`（`initialize`、`get_usage`、`mcp_status`、`set_permission_mode`、`set_model`、`interrupt`、`rewind_files`），并按 `request_id` 严格匹配乱序返回的 `control_response`，附带宿主侧超时保护。
- **工作区信任与用户配置保留**：
  - 未信任席位以 `--setting-sources user`、仅含 `acr_world` 的属主权限 `--mcp-config` 与 `manual` 权限模式启动，隔离仓库级 `.claude/` 配置/Hook 与 `.mcp.json`，同时完整保留用户自身的全局 MCP 服务器、`claude.ai` 连接器、技能与插件。
  - 已信任席位省略 `--setting-sources`，按 Claude Code 原生行为加载用户、项目与本地配置。驱动不对用户的 MCP、连接器、插件或技能施加额外白名单校验，CLI 版本差异也仅作为非阻塞的界面提示展示。
- **消息关联、子代理与回滚**：每条外发用户消息均分配新 UUID；提前到达的子代理帧（`parent_tool_use_id`）会先缓存直至 `system:task_started` 抵达；支持后台子代理在父轮次结束后触发的 `system:task_notification` 自主唤醒；将进程累计 `result.total_cost_usd` 换算为每轮次增量；支持 `--resume-session-at` 会话撤回与 `CLAUDE_CODE_ENABLE_SDK_FILE_CHECKPOINTING=1` 原生文件检查点回滚。

### 3.3 Antigravity 与通用 ACP 驱动（`GenericAcpDriver`）

- **启动与传输**：通过标准 JSON-RPC 2.0 NDJSON（stdio）接入 **Antigravity（`agy acp --stdio`）**，同时兼容通用 ACP 运行框架（`gemini --acp`、`opencode acp`）。
- **能力协商**：在 `initialize` 阶段同时兼容 camelCase 与 snake_case 字段，优先使用 `session/resume`，在回退至 `session/load` 时对历史重放事件进行隔离，避免触发实时副作用。
- **安全客户端能力声明**：保持 `fs: { readTextFile: false, writeTextFile: false }` 与 `terminal: false`，确保 `agy` 维持原生差异编辑而不退化为整文件覆盖写回。
- **实时权限策略与中途引导**：在 `session/request_permission` 回调中动态执行「手动审批」、「工作区自动」、「智能审批」（当会话提供 `auto` 模式时切换）与「完全控制」，并识别直连与代理 MCP 工具审批标题。在 `agy >= 1.5.0` 上直接通过后续 `session/prompt` 实现轮次中引导而不中断子代理，同时使用会话级派发许可避免 `session/cancel` 抢跑。
- **后台延时续传**：处理后台命令或定时任务在 `session/prompt` 结束后触发的脱离式唤醒流（最终以 `usage_update` 结束）。

### 3.4 跨平台进程安全机制

- **拒绝脚本包装器**：在 Windows 上拒绝 `.cmd`、`.bat`、`.ps1` 包装脚本并在全平台拒绝相对路径，防止命令行参数转义破坏或孤儿进程残留。
- **进程树级管控**：Windows 下为每个席位分配 Win32 **Job Object**（`JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE` + `CREATE_NO_WINDOW`），macOS/Linux 下使用独立进程组（`setpgid` / `killpg`），确保停止席位或探针超时时回收完整子进程树。
- **非阻塞 `stderr` 排空与有界 NDJSON**：异步将 `stderr` 排入至少 64 KiB 环形缓冲区（足以容纳超长 OAuth 登录链接）防止管道死锁；NDJSON 单行上限 `64 MiB`，并按 UTF-8 字符边界安全截断。

---

## 4. `acr_world` MCP 桥接（`acr mcp serve`）

所有代理通过统一的 stdio MCP 侧车（`acr mcp serve`）经本地私有 IPC 与守护进程通信（Windows 上为带当前用户 SID DACL 的 Named Pipe，Unix 上为 `0600` 权限 UDS）。守护进程始终从操作系统内核读取对端 PID，并校验一次性引导随机码（Bootstrap Nonce）。

### 冻结的 16 个扁平结构工具

所有工具均采用扁平 JSON Schema（零 `$ref`、`anyOf`、`oneOf`），完整名称 `mcp__acr_world__<name>` 严格小于 64 字符：

- **房间感知与互动（服务端验证通过后免审批）**：
  - `world_get_self`、`world_look`、`world_list_agents`、`world_recent_events`、`world_speak`、`world_emote`、`world_move_to`
- **协作通信与生涯统计（调用时执行策略校验）**：
  - `world_message_agent`（`notify`、`ask`、`handoff`、`answer`）、`world_ask_user`（非敏感交互提问兜底）、`world_get_my_stats`、`world_get_leaderboard`
- **项目公会白板（调用时执行策略校验）**：
  - `board_read`、`board_post`、`board_claim_task`、`board_update_task`、`board_pin_artifact`

每个席位均设有速率限制（每分钟最多 8 次发言、12 次表情、6 次走动）。跨项目可见性与通信受 `GuildSettings.scopeAgentsToProjects`（默认开启）约束，并由每项目唤醒限流桶（`agentWakes`、`agentTurnsPerMinute`、`wakeDebounceSeconds`）与因果链预算防止唤醒风暴。

---

## 5. 桌面外壳（`apps/desktop/src-tauri`）与前端（`apps/web`）

### Tauri v2 安全边界与窗口管理

- `build.rs` 为每个注册的 IPC 命令生成独立权限清单，由 `capabilities/default.json` 严格限定仅授予 `windows: ["main"]`。
- `tests/command_permissions.rs` 在 `cargo test -p acr-desktop` 中强制校验命令注册与权限清单完全一致。
- `WindowStateManager`（`apps/desktop/src-tauri/src/window_settings.rs`）维护 `960x600` 的安全逻辑最小尺寸（小屏动态收缩、8K 安全上限），将窗口位置、尺寸、最大化与全屏状态防抖持久化至 `<data-dir>/window-state.json` 并适配多显示器工作区，同时暴露仅限主窗口调用的 `get_window_fullscreen` / `set_window_fullscreen` 命令与 `acr://window-fullscreen` 状态同步事件。
- `updater.rs` 封装 Tauri v2 原生 `tauri-plugin-updater`，仅向主窗口暴露 `check_for_updates`、`download_update` 与 `install_update` 命令：从 GitHub Releases 读取 `latest.json`，后台下载时自动执行 minisign 签名校验并通过 `acr://update-progress` 推送进度，安装前先调用 `daemon.graceful_shutdown()` 安全关闭守护进程与 SQLite，再由用户确认后原地重启升级。
- 二级 `preview-*` WebView 不拥有任何 Tauri 能力，启用无痕存储，锁定导航源并禁止弹窗。
- 外部链接命令（`open_external_url`）仅允许无凭据的紧凑 `https://` 地址。

### 前端架构（`apps/web`）

- **状态分层**：Zustand Store 按职责拆分（`guildStore` 管理守护进程状态与写操作，`uiStore` 将界面/主题/布局持久化至单个 `acr.ui` 键，另设 `activityStore`、`harnessHealthStore`、`companionConfigStore`、`trustReviewStore`、`setupWizardStore`）。
- **传输适配层（`apps/web/src/services/`）**：统一类型化客户端接口对接三种运行模式：
  - **Tauri 桌面适配器**：直连内嵌 Rust 守护进程。
  - **远程随行适配器**：经认证 HTTPS + 只读 WebSocket，配精简运行时守卫（`wireGuards.ts`）。
  - **演示沙盒适配器**：纯浏览器本地模拟，支撑 `pnpm dev:web` 与视觉验证。
- **3D 公会小屋引擎（`apps/web/src/campus/`）**：Three.js 等距正交渲染器，支持四向家具贴图（`SE`、`SW`、`NW`、`NE`）、分层骨骼角色动画器（`RigAnimator`）、模块化主题美术包（`pack-default`、`pack-modern`、`pack-cyberpunk`）、动态光照氛围、建造模式虚影预览、基于 WebGL `maxTextureSize` 的像素倍率上限保护（`pixelRatioForViewport`），以及自适应 GPU 帧率节流（高画质 / 均衡 / GPU 节能，窗口隐藏或失焦时自动降帧）。
- **统一产物预览与可移动分栏布局**：
  - `ArtifactCard` / `ArtifactList`（`apps/web/src/features/shared/ArtifactCard.tsx`）统一了公会白板（`PinnedArtifactsPane.tsx`）与伙伴详情（`ArtifactsTab.tsx`）的产物展示，结合后端 MIME 推断与嗅探（`crates/acr-core/src/artifact_fs.rs`），支持 Markdown、代码/文本、图片/视频/音频、严格沙盒隔离的 HTML 预览（`sandbox="allow-scripts"`、`referrerPolicy="no-referrer"`、纵深 `<meta>` CSP、「渲染预览 / 源代码」切换）以及卡片级一键全屏查看。
  - `PanelResizeHandle`（`apps/web/src/ui/primitives/PanelResizeHandle.tsx`）在 `GuildDrawer`（经 `drawerBounds.ts` 限制保留 `320px` 画布宽度）与铺满窗口的 `InspectorDrawer` 分栏视图（经 `splitLayout.ts` 约束边界并持久化至 `uiStore.inspectorSplitWidthPx`）中复用同一拖动分隔手柄。

### 已知能力边界与后续规划

- **ACP / Antigravity（`agy`）单轮回退检查点**：Claude Code（`--resume-session-at` 与文件检查点）与 Codex（`thread/rollback`）均支持原生单轮回退。当前 ACP 协议尚未提供单轮对话回滚或文件检查点恢复接口，因此 ACP 伙伴暂不显示「撤销此轮」，待上游协议补充检查点能力（或引入可选 Git 快照）后再支持。
- **仅限 PTY 的交互式终端命令**：`crates/acr-core/src/command_registry.rs` 中标记为 `PtyOnly` 的斜杠命令（如 `/login`、`/config`、`/doctor`、`/terminal-setup`、`/ide`）依赖完整伪终端（ConPTY/PTY 与终端模拟器）。结构化无头协议（`stream-json`、`app-server`、`acp --stdio`）本身不会返回可拦截的交互式命令，因此对话输入框暂不执行此类命令，建议改用系统终端或应用内置设置页（如内置 CLI 登录流程）。
- **历史搜索扩展性（SQLite FTS5）**：跨表历史搜索（`crates/acr-core/src/sqlite/search.rs`）当前基于时间序索引分页配合 `instr(lower(...), ?)` 字面子串扫描，覆盖 `messages`、`activity_log`、`whiteboard_posts`、`whiteboard_tasks` 与 `agent_inbox`。该方案在 v1 初期架构简洁且适用于中小体量本地数据库；未来随着长期历史积累，计划通过增量数据库迁移引入 SQLite FTS5 全文索引虚拟表（兼顾中英文检索的分词或 trigram 方案）以提升大规模检索性能。
