---
description: 每个目录放什么，crate 之间怎样依赖，以及官网和文档在哪里。
---

# 仓库结构

```text
agent-connect/
├── apps/
│   ├── web/                 React + Three.js 前端，桌面和远程共用
│   └── desktop/src-tauri/   Tauri v2 外壳：窗口、托盘、更新、IPC 命令
├── crates/
│   ├── acr-core/            领域模型、规则、SQLite 存储
│   ├── acr-drivers/         各 CLI 的驱动
│   ├── acr-daemon/          守护进程：调度、房间工具、远程服务
│   └── acr-cli/             acr 命令行和 MCP 桥接
├── packages/shared-types/   和 Rust 一一对应的 TypeScript 类型
├── assets/
│   ├── pack-fantasy/        角色、骨骼、图标和奇幻场景
│   ├── pack-modern/         现代场景
│   └── pack-cyberpunk/      赛博场景
├── tools/                   开发、打包、截图和动画检查脚本
├── docs/                    仓库内的 Markdown 文档和设计记录
└── website/                 官网和这份文档，独立的 pnpm 项目
```

## 依赖方向

依赖只能向下，不能成环。编译器会替我们守住这条规则。

```mermaid
flowchart BT
  core[acr-core<br/>规则和存储]
  drivers[acr-drivers<br/>CLI 协议] --> core
  daemon[acr-daemon<br/>调度和服务] --> drivers
  daemon --> core
  cli[acr-cli] --> daemon
  desktop[acr-desktop<br/>Tauri] --> daemon
  web[apps/web] --> types[shared-types]
  types -. 手工对应 .- core
```

| crate | 不能依赖 | 原因 |
| :--- | :--- | :--- |
| `acr-core` | `axum`、`tauri`、`clap`、进程启动 | 规则可以单独测试 |
| `acr-drivers` | `acr-daemon`、SQLite、Tauri | 驱动只关心协议 |
| `acr-daemon` | Tauri | 守护进程可以无界面运行 |

`acr-core` 的存储部分在 `sqlite` 功能开关之下，所以测试它要加 `--features sqlite`。

## 每个 crate 的重点文件

### acr-core

| 文件 | 内容 |
| :--- | :--- |
| `domain.rs` | 项目、席位、CLI 种类、审批模式等核心类型 |
| `runtime.rs` | 操作状态、审批、会话围栏 |
| `approval_modes.rs` | 每个模式在每个 CLI 上的效果 |
| `setting_specs.rs` | 所有设置项：范围、默认值、生效时机 |
| `persona.rs`、`prompt_templates.rs` | 人设和附加给代理的指令 |
| `auto_wake.rs`、`cron.rs` | 定时唤醒的时间计算 |
| `coins.rs` | 金币规则 |
| `sqlite/` | 存储实现，按领域分文件 |

### acr-drivers

| 位置 | 内容 |
| :--- | :--- |
| `trait_def.rs` | `AgentDriver` 和 `DriverSession` 接口 |
| `protocol.rs` | 请求、事件和错误的统一类型 |
| `claude/`、`codex/`、`acp/`、`byok/` | 各驱动的实现 |
| `transport.rs`、`ndjson.rs` | 管道、限流和背压 |
| `process.rs` | 跨平台的进程树管理 |
| `discovery.rs` | 查找已安装的 CLI |

### acr-daemon

| 位置 | 内容 |
| :--- | :--- |
| `runtime_manager/` | 每位代理的运行时：派发、审批、常驻会话、额度 |
| `scheduler.rs` | 优先级队列 |
| `mcp_tools/` | 房间和白板工具 |
| `companion.rs` | 远程访问的 HTTP 和 WebSocket |
| `worktree.rs` | Git Worktree |
| `coins.rs` | 金币铸造 |
| `events.rs` | 推送给界面的事件 |

### 桌面外壳

| 文件 | 内容 |
| :--- | :--- |
| `ipc_commands.rs` | 前端可以调用的命令 |
| `artifact_protocol.rs` | `acr-artifact://` 产物协议 |
| `preview.rs` | 隔离的网页预览窗口 |
| `updater.rs`、`tray.rs`、`window_settings.rs` | 更新、托盘、窗口 |

## 官网与文档

`website/` 有自己的 `package.json` 和锁文件，不引用 `apps/` 或 `packages/`。这份文档的源文件在 `website/docs/`，页面底部的链接可以直接打开对应的文件。

```bash
cd website
pnpm install
pnpm dev:docs   # http://localhost:5182/docs/
pnpm build      # 官网和文档一起输出到 dist/
```
