# 系统架构与驱动协议

[English](./architecture.md) | **简体中文** | [开发者指南](./dev-guide.zh-CN.md) | [用户指南](./user-guide.zh-CN.md)

本文档介绍 **Agent Connect! Re: Code** 的整体分层架构，涵盖纯 Rust 核心守护进程、五轴运行时状态机、原生审批模式映射、多 CLI 驱动协议、`acr_world` MCP 桥接、远程随行与远程电脑服务、Tauri v2 桌面外壳以及 React + Three.js 3D 前端。

各类接口与表结构的权威清单直接以源码为准，不再在文档中手工抄录维护：

- **SQLite 数据库架构**：`crates/acr-core/migrations/0001_init.sql`（`SCHEMA_VERSION = 1`）
- **通信契约 DTO（Rust/TS 1:1 镜像）**：`crates/acr-core/src/` 与 `packages/shared-types/src/`
- **Tauri 桌面端 IPC 权限清单**：`apps/desktop/src-tauri/build.rs` 与 `apps/desktop/src-tauri/capabilities/default.json`
- **远程随行 HTTP/WS 路由**：`crates/acr-daemon/src/companion/`

---

## 1. 整体系统架构

```text
+-----------------------------------------------------------------------+
|  前端应用 (apps/web: React 19 + Zustand + Tailwind + Three.js)        |
|  - 3D 公会小屋渲染引擎（WebGL，模块化 WebP 场景美术包）                  |
|  - 公会工作台（多分栏、内联审批、代码差异审阅、产物预览）                 |
+----------------------------------+------------------------------------+
                                   | 类型化 Tauri IPC（`invoke` / `acr://event`）
                                   | 或远程随行 HTTP + 只读 WebSocket
                                   v
+-----------------------------------------------------------------------+
|  Tauri v2 桌面外壳 (apps/desktop/src-tauri)                            |
|  - 自动生成命令级 ACL，严格限定仅授权给 `main` 主窗口                    |
|  - 系统托盘、窗口状态、原生自动更新、`acr-artifact://` 自定义协议        |
+----------------------------------+------------------------------------+
                                   | 进程内 `DaemonHandle`（或无界面 `acr-daemon`）
                                   v
+-----------------------------------------------------------------------+
|  纯 Rust 核心守护进程 (crates/acr-daemon + crates/acr-core)            |
|  - 单写入器 SQLite WAL（`guild.sqlite` 与同目录 `.lock` 锁文件）        |
|  - 五轴运行时状态机、幂等持久操作准入                                   |
|  - 统一调度器、可选 Git Worktree 管理器、计量账本与金币                 |
|  - 本地私有 IPC（Named Pipe / UDS）+ 可选 `axum` 远程随行服务          |
+-------------------+-----------------------------------+---------------+
                    |                                   |
   AgentDriver 接口 |                                   | 本地私有 IPC
                    v                                   v
+---------------------------------------+   +---------------------------+
|  运行框架驱动层 (crates/acr-drivers)   |   | `acr` CLI / MCP 侧车      |
|  - CodexDriver (`codex app-server`)   |   | (crates/acr-cli)          |
|  - ClaudeCodeDriver (`stream-json`)   |   | - `acr mcp serve`         |
|  - GenericAcpDriver (`agy`, `gemini`) |   | - `companion`、`doctor`、  |
|  - ByokApiDriver (安全失效关闭 API)    |   |   `layout`、`world`、      |
|                                       |   |   `board`、`stats`、`daemon`
+---------------------------------------+   +---------------------------+
```

### 模块边界与序列化约定

工作区依赖严格无环：`acr-core`（不依赖 `axum`、`tauri`、`clap` 或进程传输层；`sqlite` 位于 feature flag 下）<- `acr-drivers`（不依赖 `acr-daemon`、SQLite 或 Tauri）<- `acr-daemon` <- `acr-cli` / `apps/desktop/src-tauri`。

| 结构 | Rust `serde` 约定 | TypeScript 表示 |
| :--- | :--- | :--- |
| 结构体字段 | `#[serde(rename_all = "camelCase")]` | `camelCase` 字段（`seatId`、`daemonEpoch`、`connGen`） |
| 字符串枚举 | `#[serde(rename_all = "snake_case")]` | `snake_case` 联合类型（`"guild_swarm"`、`"auto_workspace"`） |
| 拒绝错误码 | `#[serde(rename_all = "SCREAMING_SNAKE_CASE")]` | `SCREAMING_SNAKE_CASE`（`"STALE_CATALOG"`、`"IDEMPOTENCY_CONFLICT"`） |
| 标签联合体 | `#[serde(tag = "kind", rename_all = "snake_case", rename_all_fields = "camelCase")]` | 以 `kind` 区分且负载字段为 `camelCase` 的联合类型 |
| 计数与字节数 | `i64`，上界 `[0, 2^53 - 1]` | `number`（`<= Number.MAX_SAFE_INTEGER`） |
| 通信时间戳 | `chrono::DateTime<chrono::Utc>`（RFC 3339 UTC） | `IsoTimestamp`（`string`）；SQLite 排序使用 `*_ms INTEGER` |
| 错误载荷 | `CoreRejection { code, message }` | `CoreRejection` |

---

## 2. 核心守护进程与五轴状态机（`acr-core`、`acr-daemon`）

### 单写入器 SQLite WAL 存储

全部持久化状态保存在 `<data-dir>/guild.sqlite`，由 `crates/acr-core/migrations/0001_init.sql` 初始化（`SCHEMA_VERSION = 1`、`PRAGMA journal_mode = WAL`、`PRAGMA synchronous = FULL`、`PRAGMA foreign_keys = ON`）：

- **写入租约（Writer Lease）**：守护进程启动、离线 `acr doctor --checkpoint` 以及离线 `acr layout import` 均通过 `std::fs::File::try_lock()` 独占锁定同级 `.lock` 文件，防止并发写冲突。
- **数据库版本兼容**：`daemon_meta` 保存 `schema_version` 与 `min_app_version`（仍可打开该数据库的最低应用版本）。仅当 `min_app_version` 高于当前应用版本时才会拒绝打开。较新但兼容的数据库不会执行迁移，也不会改写这两个值。升级在执行第一个编号步骤前写入一份 `guild.sqlite.bak-v<版本>-<UTC 时间>` 备份，启动时只保留最新的两份（规则见 `docs/dev-guide.zh-CN.md`）。
- **单调递增 `daemon_epoch`**：每次守护进程启动递增。所有实时推送、审批与写操作均携带 `daemonEpoch`，隔离重启前遗留的延迟回调或过期事件。
- **幂等持久操作准入（`admit_operation`）**：所有提示词或操作写请求会计算规范请求的 SHA-256 `request_digest`，在单个 SQLite 事务中校验 `(principal_id, client_request_id)`：摘要一致时返回去重确认，不一致时以 `IDEMPOTENCY_CONFLICT` 拒绝。
- **三套严格分离的计量账本**：
  1. `account_quotas` 与 `quota_history`：服务商回报的账户额度窗口（如 5 小时 / 7 天额度）。
  2. `usage_samples`：按轮次去重的 Token 与已上报 USD 费用增量（结合 `__watermark__` 累计水位基线）。
  3. `session_context_metrics`：按 `(daemon_epoch, conn_gen)` 隔离的实时上下文窗口占用。
- **公会金币（`crates/acr-daemon/src/coins.rs`、`crates/acr-core/src/sqlite/coins.rs`）**：守护进程的 `CoinEngine` 每秒为运行中的轮次铸造 1 枚金币，每个运行中的子代理再加 1 枚（等待审批、排队提示词、空闲席位、电脑睡眠以及 10 分钟无输出均不计），存入「金币铸造机」托盘（`coin_mint_tray`）。计数在轮次结束时保存，且至多每分钟保存一次。收取的金币计入 `coin_accounts` 中的公会余额，每次余额变动都写入一行 `coin_entries`。付费家具在建造模式的同一事务中按件购买（`furniture_ownership`；撤销即退款）。代理在轮次结束时领取零花钱，用于守护进程安排的空闲外出（咖啡、零食、街机；最高分存于 `arcade_scores`），以及自己决定送给同伴的礼物（`world_give_gift`）。公会会长也可以投喂代理（`treats`）。数值统一存放在 `packages/shared-types/src/coinEconomy.json`，Rust 通过 `include_str!` 读取。

### 五个正交运行时维度

每个伙伴席位的实时状态（`SeatRuntimeSnapshot`）由五个互不耦合的维度组成：

1. **传输与会话绑定**：由 `(connectionId, seatId, daemonEpoch, connGen, harnessSessionId)` 围栏隔离。
2. **操作槽位（Operation Slot）**：严格校验的有限状态机（`queued -> dispatching -> accepted -> terminal`，另含 `cancelling` 与 `indeterminate`）。守护进程崩溃恢复时将前序未决轮次标记为 `indeterminate`，绝不盲目重发。
3. **并发待处理审批与交互提问队列**：以 `(connection_id, native_request_id)` 唯一标识，独立追踪决策状态、投递状态与厂商确认状态；支持不透明选项 `offeredChoices[]`、超时过期以及密钥字段掩码（密钥回答绝不写入聊天历史或日志）。
4. **工作区写入锁（Workspace Writer Lease）**：绑定至 `holderConnectionId` 与 `processTreeId`；SQLite `BEFORE UPDATE` 触发器在 `process_tree_verified_dead = 0` 时拒绝释放租约。
5. **账户认证状态（`AuthState`）**：按 `(provider, account_id)` 追踪 `ok`、`expired`、`rate_limited` 与 `quota_exhausted`。

### 工作区与可选 Git Worktree 管理

- **共享项目目录（默认，`use_worktrees = false`）**：多位代理直接在已绑定的项目目录内并发工作，代码修改会实时反映在你的编辑器中。
- **可选独立 Git Worktree（`use_worktrees = true`）**：开启后，首位席位使用主仓库工作目录（在 SQLite 事务中原子预留）；后续席位自动在 `<data-dir>/worktrees/<repo-hash>/` 下基于 `acr/<seat>` 分支创建隔离 Worktree（每项目最多 16 个）。
- **不可拆分仓库的处理**：在开启 `use_worktrees = true` 的非 Git 目录或无法安全创建 Worktree 的仓库（如尚无首次提交或存在不兼容配置）上，额外轮次会明确返回 `Conflict` 失败并给出提示，而不会静默排入 FIFO 队列。
- **加固的 Git 执行环境**：内部工作区/Worktree Git 命令统一禁用 Hook、禁用 `fsmonitor`、禁用远程网络协议、设置 `GIT_LFS_SKIP_SMUDGE=1` 并附带超时限制。

---

## 3. 原生审批模式映射

下表定义了 `acr-drivers` 强制执行的原生 CLI 权限映射（英文版 `docs/architecture.md` 中的原表由 `crates/acr-drivers/tests/m0_contract_lab.rs` 自动校验）：

| 模式 | Codex policy | Codex thread sandbox | Codex turn sandbox | Codex reviewer | Claude permission mode |
| --- | --- | --- | --- | --- | --- |
| manual | untrusted | workspace-write | workspaceWrite | user | manual |
| auto_workspace | on-request | workspace-write | workspaceWrite | user | acceptEdits |
| smart | on-request | workspace-write | workspaceWrite | auto_review | auto |
| full_control | never | danger-full-access | dangerFullAccess | user | bypassPermissions |

- **默认未信任原则**：未信任项目将所有席位限定为 `manual` 模式，并隔离仓库级 Hook、MCP 与配置，同时保留用户自身的全局配置。
- **配置变更检测**：若受信任项目中的 `.codex/**`、`.claude/settings.json`、`.claude/settings.local.json` 或 `.mcp.json` 发生变动，守护进程会发出 `seat_notice`（`project_settings_changed`）并重新隔离项目配置，直至用户复查确认。
- **智能审批回退**：若当前 CLI 版本、模型或账户不支持 `smart` 审批，本轮次会自动回退到 `auto_workspace` 并发出 `smart_unavailable` 提示，同时保留已保存的模式配置。

---

## 4. 运行框架驱动与通信协议（`crates/acr-drivers`）

所有编程 CLI / API 驱动统一实现 `AgentDriver` 接口，在启动进程前必须构造经校验的 `VerifiedLaunchPlan`，并通过两条独立通道输出 `FencedDriverEvent`：

- **控制通道（保证送达）**：会话绑定、审批请求、用户提问、轮次结束、认证与额度变化、错误。
- **增量通道（可合并且有界）**：流式文本与思考片段、进度更新，确保高频流输出不会饿死审批或中断指令。

### 4.1 Codex 驱动（`codex app-server`）

- **启动与传输**：直接启动原生 `codex` 可执行文件（绝不调用 `codex.cmd`），附带 `app-server --stdio -c thread_unload_delay_secs=0`，并在 Shell 环境变量策略中排除 `ACR_*`。传输格式为原始 stdio NDJSON（Codex 省略 `"jsonrpc"` 字段）。
- **异步多路复用循环**：由于 `codex app-server` 会在请求与响应之间主动推送通知（`account/updated`、`configWarning` 等），并使用独立自增整数 ID 发起 `ServerRequest` 审批，stdout 读取循环采用非阻塞分流，将通知副作用派发到独立 Tokio 任务避免死锁。
- **线程与轮次策略**：跟踪每线程写入锁及卸载完成事件（`thread/unsubscribe` -> `thread/closed`）。由于 `thread/resume` 不保留历史推理强度，每次 `turn/start` 均显式传入 `effort`、`approvalPolicy`、`approvalsReviewer`（`user` 或 `auto_review`）及 `sandboxPolicy`。
- **工作区信任与用户配置保留**：未信任席位传入 `-c projects={<cwd 及祖先>={trust_level="untrusted"}}`，阻止仓库级 `.codex/config.toml`、仓库 MCP 与仓库 Hook 加载，同时保留用户自身的全局 Hook、插件与 MCP 服务器。健康检查同时调用 `config/read`，确保界面显示的默认模型与推理强度与用户实际配置一致。
- **审批、子代理与撤回**：通过 `itemId` 将文件改动、命令执行与权限审批关联到缓存的 `ThreadItem`；追踪 `collabAgentToolCall` 子线程（`receiver_thread_ids`）以支持子代理直连引导与整条谱系中断；支持 `skills/list`、Plan 模式、`thread/revert` 会话撤回及只读用量/转录查询。

### 4.2 Claude Code 驱动（`stream-json`）

- **启动与传输**：直接启动原生 `claude` 可执行文件，使用 `-p --input-format stream-json --output-format stream-json --verbose --include-partial-messages --forward-subagent-text --replay-user-messages --permission-prompt-tool stdio`。
- **乱序控制协议**：通过 stdio 发送 `control_request`（`initialize`、`get_usage`、`mcp_status`、`set_permission_mode`、`set_model`、`interrupt`、`rewind_files`），并按 `request_id` 严格匹配乱序返回的 `control_response`，附带宿主侧超时保护。
- **工作区信任与用户配置保留**：
  - 未信任席位以 `--setting-sources user`、仅含 `acr_world` 的属主权限 `--mcp-config` 与 `manual` 权限模式启动，隔离仓库级 `.claude/` 配置/Hook 与 `.mcp.json`，同时完整保留用户自身的全局 MCP 服务器、`claude.ai` 连接器、技能与插件。
  - 已信任席位省略 `--setting-sources`，按 Claude Code 原生行为加载用户、项目与本地配置。
- **消息关联、计量与回滚**：每条外发用户消息均分配新 UUID；提前到达的子代理帧（`parent_tool_use_id`）会先缓存直至 `system:task_started` 抵达；支持后台子代理在父轮次结束后触发的 `system:task_notification` 自主唤醒；将进程累计 `result.total_cost_usd` 换算为每轮次增量；支持 `--resume-session-at` + `--fork-session` 会话撤回与 `CLAUDE_CODE_ENABLE_SDK_FILE_CHECKPOINTING=1` 原生文件检查点回滚。

### 4.3 Antigravity 与通用 ACP 驱动（`GenericAcpDriver`）

- **启动与传输**：通过标准 JSON-RPC 2.0 NDJSON（stdio）接入 **Antigravity（`agy acp --stdio`）** 与通用 ACP 运行框架（`gemini --acp`、`opencode acp`）。
- **能力协商与安全声明**：在 `initialize` 阶段同时兼容 camelCase 与 snake_case 字段，优先使用 `session/resume`（回退至 `session/load` 时隔离重放事件），并声明 `fs: { readTextFile: false, writeTextFile: false }` 与 `terminal: false` 以保留 `agy` 原生差异编辑。
- **权限、实时引导、子代理生命周期与后台续传**：在 `session/request_permission` 中执行四种审批模式；在 `agy >= 1.5.0` 上通过后续 `session/prompt` 实现轮次中引导而不中断子代理（配会话级派发许可防 `session/cancel` 抢跑）；可复用异步子代理在父轮次结束时转为 `Idle` 睡觉待命而非立即退场，并在父会话驻留 `pinned_sessions` 期间继续追踪转录并实时落库子代理进度；支持以 `usage_update` 收尾的脱离式后台唤醒。
- **语义化工具命令解析层（`crates/acr-drivers/src/tool_parser.rs`）**：定义统一的 `ParsedToolCommand` / `ParsedToolOutput` 语义模型与 `trait ToolCommandParser`，由各 CLI / 厂商分别实现（`claude`、`codex`、`acp/agy`、`acp/gemini`、`acp/opencode`）。解析字段与原始输入同步执行键名级敏感脱敏后写入 `chat_entries.metadata_json`，前端 `ToolCallCard.tsx` 纯渲染并保留原始 JSON 切换。

### 4.4 跨平台进程安全机制

- **仅允许原生可执行文件**：在 Windows 上拒绝 `.cmd`、`.bat`、`.ps1` 包装脚本并在全平台拒绝相对路径。
- **进程树级管控**：Windows 下使用 Win32 **Job Object**（`JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE` + `CREATE_NO_WINDOW`），macOS/Linux 下使用独立进程组（`setpgid` / `killpg`）。
- **非阻塞 `stderr` 排空与有界 NDJSON**：异步将 `stderr` 排入至少 64 KiB 环形缓冲区防止管道死锁；NDJSON 单行上限 `64 MiB`，按 UTF-8 字符边界安全截断。

---

## 5. 本地私有 IPC 与 `acr_world` MCP 桥接（`acr mcp serve`）

本机 `acr` 命令行与统一 stdio MCP 侧车（`acr mcp serve`）均通过零回环 TCP 的本地私有 IPC 连接守护进程：

- **Windows**：Named Pipe，启用 `FILE_FLAG_FIRST_PIPE_INSTANCE`、`PIPE_REJECT_REMOTE_CLIENTS`、当前用户 SID DACL 及内核级 `GetNamedPipeClientProcessId` + Job Object 校验。
- **macOS / Linux**：Unix Domain Socket（父目录 `0700`、套接字 `0600`）与内核对端凭据校验（`SO_PEERCRED` / `LOCAL_PEERPID`）。
- **主体隔离**：握手后按身份严格隔离为 `SeatMcp`（`acr mcp serve`，带一次性引导随机码）或 `LocalUser`（`acr doctor`、`layout`、`companion`、`world`、`board`、`stats`）。

### 冻结的 20 个扁平结构工具（`crates/acr-daemon/src/mcp_tools.rs`）

所有工具采用扁平 JSON Schema（零 `$ref`、`anyOf`、`oneOf`），完整名称 `mcp__acr_world__<name>` 严格小于 64 字符：

- **房间感知与互动（服务端验证通过后免审批）**：
  - `world_get_self`、`world_look`、`world_list_agents`、`world_recent_events`、`world_speak`、`world_emote`、`world_move_to`
- **协作通信（调用时执行策略校验）**：
  - `world_message_agent`（`notify`、`ask`、`handoff`、`answer`）、`world_ask_user`（非敏感交互提问兜底）
- **信箱（只读，不会移动角色）**：
  - `world_read_mailbox`：非紧急通知（点心、摸摸头、同伴礼物、街机纪录），绝不会唤醒代理。只要还有未读通知，每次 `acr_world` 回复末尾都会附一行未读提醒（结构化内容中为 `mailbox_unread`）。
  - `world_give_gift`：生活模式的代理用自己的钱包给同项目的同伴送摸摸头、咖啡、点心、蜂蜜司康、魔力芭菲或 MVP 奖杯。付款与信箱通知在同一事务中完成，走到对方工位只是演出。
- **项目公会白板（调用时执行策略校验）**：
  - `board_read`、`board_list_tasks`、`board_post`、`board_create_task`、`board_claim_task`、`board_update_task`、`board_pin_artifact`、`board_list_artifacts`、`board_read_artifact`
  - `board_read` 会给用户亲自写的留言标上 `fromUser: true`，其余留言都是来自代理的不可信文本。用户交接的任务不带此标记，因为代理也能修改任务内容。

每个席位均设有速率限制桶（`world_speak`：8 次/分、突发 3；`world_ask_user`：4 次/分、突发 2；`world_emote`：12 次/分、突发 4；`world_move_to`：6 次/分、突发 2）。跨项目可见性与通信受 `GuildSettings.scopeAgentsToProjects`（默认开启）、每项目唤醒限流桶（`agentWakes`、`agentTurnsPerMinute`、`wakeDebounceSeconds`）与因果链追踪约束。

---

## 6. 远程随行与远程电脑服务（`axum`）

默认失效关闭（`transportMode == "disabled"`）。显式启用后支持两种传输模式：

- **`LanHttp`（`http://<private-ipv4>:<port>`）**：局域网直连 HTTP（默认端口从 `41732` 起自动选择，自动检测私有 IPv4 网卡；不加密，适用于可信局域网或 WireGuard / Tailscale 网络）。
- **自定义 HTTPS 源（`https://...`）**：运行在用户自建 HTTPS 反向代理或隧道（如 Tailscale Serve、Caddy、Nginx、Cloudflare Access）之后，将 HTTP 与 WebSocket 流量转发至本机回环端口。

除内嵌于桌面端外，还可通过 `acr-daemon`（`--companion-lan` 或 `--companion-origin`、`--web-dist`）以无界面模式运行，并通过本机认证 IPC 命令 `acr companion`（`set-passphrase`、`pair --pocket | --desktop`、`status`、`devices`、`revoke`）完成口令设置、配对与撤销。在缺少系统钥匙串的无界面服务器上，密钥自动回退至仅属主可读写的 `<data-dir>/vault.json`（`0600`）。

### 访问级别与安全约束

- **认证、口令直连与 CSRF**：设备登录校验 Argon2id 哈希存储的口令（至少 8 位且包含数字与字母，`MIN_COMPANION_PASSPHRASE_LEN = 8`，已移除 6 位动态密码）。口令直连（`challenge_id: None`）会对旧库弱口令二次拦截，并支持 `?mode=pocket` 缩窄权限范围与「保持登录状态」开关（未勾选时仅在内存存续，刷新页面后拒绝 `/api/v1/auth/session` 续期）。所有写操作 `POST` 路由强制校验精确 `Origin`、CSRF 校验值、实时权限范围及当前 `expectedDaemonEpoch`。`GET /api/v1/ws` 为严格只读流，收到客户端写入帧或设备撤销时立即断开。
- **随行模式（`companion:read` / `companion:write`）**：不暴露宿主机磁盘路径、人设原文及原始/解析后的工具输入输出，并禁止远程提高审批模式（`POLICY_DENIED`）。
- **远程电脑模式（`companion:desktop`）**：提供与本机桌面端一致的完整功能（项目管理、本机路径补全、文件/差异审阅、Git 操作、产物、CLI 登录、设置与建造模式）。只读查看工作区外宿主机文件会经过规范路径敏感目录黑名单校验（`check_remote_host_file_allowed_with_data_dirs`，拦截 ACR 自身数据/产物目录、系统与 CLI 凭据目录、`.env*` 与 Shell 历史，并在打开句柄后复核最终路径防 TOCTOU）。远程设备管理、口令修改、远程审批策略与监听配置严格限定在本机执行。

---

## 7. 桌面外壳（`apps/desktop/src-tauri`）与前端（`apps/web`）

### Tauri v2 安全边界、自定义协议与自动更新

- **命令 ACL 一致性**：`build.rs` 为每个注册命令生成独立权限文件并由 `capabilities/default.json` 严格限定仅授予 `windows: ["main"]`；`tests/command_permissions.rs` 在 `cargo test -p acr-desktop` 中强制校验一致性。
- **窗口管理**：`WindowStateManager`（`window_settings.rs`）强制执行 `960x600` 安全逻辑最小尺寸（小屏动态收缩），将窗口位置、大小及最大化/全屏状态持久化至 `<data-dir>/window-state.json` 并适配多显示器，并通过 `acr://window-fullscreen` 同步系统全屏状态。
- **原生自动更新（`updater.rs`）**：封装 `tauri-plugin-updater`，仅向主窗口暴露 `check_for_updates`、`download_update` 与 `install_update` 命令。检测 GitHub Releases 的 `latest.json`，下载时强制执行 minisign 签名与版本校验（`requireSignedVersion: true`），通过 `acr://update-progress` 推送进度，安装前先调用 `daemon.graceful_shutdown()` 安全落盘再重启升级。
- **HTML 产物协议（`acr-artifact://`，`artifact_protocol.rs`）**：专用只读自定义协议，仅响应来自 `main` 主窗口的 `GET` 请求，用于渲染白板 HTML 产物、受作用域约束的 `_ws/<scopeToken>/...` 工作区子资源以及有界 `_inline/<previewId>` 内嵌 HTML 预览。强制附加 HTTP CSP（保持 `connect-src 'none'`、`form-action 'none'`、`frame-src 'none'`、`object-src 'none'`）与 `X-Content-Type-Options: nosniff`；默认拦截外部 `https:` 资源，仅在项目受信任或通过特权 Tauri IPC 显式放行（`allow_artifact_external_assets` / `register_inline_html_preview`）后允许加载，绝不接受 URL 查询参数开关。
- **隔离预览 WebView 与外链**：二级 `preview-*` WebView 无任何 Tauri 能力，锁定导航源、禁用弹窗并运行于无痕模式；`open_external_url` 仅放行无凭据的 `https://` 地址。

### 前端架构（`apps/web`）

- **状态分层**：`apps/web/src/stores/` 下的模块化 Zustand Store，分别管理守护进程状态与操作、持久化界面偏好（`acr.ui`）、动态/健康/更新状态以及弹窗流程。
- **传输适配层（`apps/web/src/services/`）**：统一类型化客户端接口对接三种适配器：**Tauri 桌面端**（类型化 IPC）、**远程随行 / 远程电脑**（经认证 HTTP + 只读 WebSocket 与运行时守卫 `wireGuards.ts`）以及 **演示沙盒**（纯浏览器本地模拟，支撑 `pnpm dev:web`）。
- **3D 公会小屋引擎（`apps/web/src/campus/`）**：Three.js 等距正交渲染器，支持四向家具贴图（`SE`、`SW`、`NW`、`NE`）、分层骨骼动画器（`RigAnimator`）、模块化主题美术包（`pack-fantasy`、`pack-modern`、`pack-cyberpunk`）、动态光照氛围、建造模式虚影预览、WebGL `maxTextureSize` 像素倍率上限保护以及自适应 GPU 帧率节流（高画质 / 均衡 / GPU 节能）。
- **公会工作台与产物预览**：`GuildWorkbench`（`apps/web/src/features/workbench/`）提供停靠或全屏多标签工作区（借助 `PanelResizeHandle` 最多拆分为 4 列可调宽分栏，配常驻活动栏，集成对话、项目对话、公会白板、差异/文件/图片审阅与内嵌/独立标签产物查看器）。HTML 产物在桌面端经 `acr-artifact://` 渲染，在浏览器与远程随行环境中回退至严格沙盒化的 `srcDoc` iframe（`sandbox="allow-scripts"`、`referrerPolicy="no-referrer"`、纵深 `<meta>` CSP、支持「渲染预览 / 源代码」切换）。

---

## 8. 已知能力边界

- **ACP / Antigravity（`agy`）单轮回退检查点**：Claude Code（`--resume-session-at` 与原生文件检查点）与 Codex（`thread/revert`）支持原生单轮回退。上游 ACP 协议目前尚未提供单轮对话回滚或文件检查点恢复接口，因此 ACP 伙伴暂不支持「撤销此轮」。
- **仅限 PTY 的交互式终端命令**：`crates/acr-core/src/command_registry.rs` 中标记为 `PtyOnly` 的斜杠命令（如 `/login`、`/config`、`/doctor`、`/terminal-setup`、`/ide`）依赖完整伪终端，因此不在结构化对话输入框中执行，请改用系统终端或应用内设置页。
- **历史搜索扩展性**：跨表历史搜索（`crates/acr-core/src/sqlite/search.rs`）当前采用时间序索引分页配合 `instr(lower(...), ?)` 字面子串匹配；面向超大规模长期历史库时，后续可通过增量迁移引入 SQLite FTS5 全文索引。
