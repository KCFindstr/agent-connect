---
description: What is in each folder, how the crates depend on each other, and where the website and the docs are.
---

# Repository layout

```text
agent-connect/
├── apps/
│   ├── web/                 React + Three.js front end, for desktop and remote
│   └── desktop/src-tauri/   Tauri v2 shell: window, tray, updates, IPC commands
├── crates/
│   ├── acr-core/            Domain model, rules, SQLite storage
│   ├── acr-drivers/         Drivers for the CLIs
│   ├── acr-daemon/          Daemon: scheduling, room tools, remote server
│   └── acr-cli/             The acr command and the MCP bridge
├── packages/shared-types/   TypeScript types that mirror the Rust types
├── assets/
│   ├── pack-fantasy/        Characters, rigs, icons and the fantasy scene
│   ├── pack-modern/         Modern scene
│   └── pack-cyberpunk/      Cyberpunk scene
├── tools/                   Scripts for development, packaging, screenshots and animation
├── docs/                    Markdown documents and design notes in the repository
└── website/                 The website and these docs, a separate pnpm project
```

## Direction of dependencies

Dependencies go one way only and never in a circle. The compiler enforces this rule.

```mermaid
flowchart BT
  core[acr-core<br/>rules and storage]
  drivers[acr-drivers<br/>CLI protocols] --> core
  daemon[acr-daemon<br/>scheduling and services] --> drivers
  daemon --> core
  cli[acr-cli] --> daemon
  desktop[acr-desktop<br/>Tauri] --> daemon
  web[apps/web] --> types[shared-types]
  types -. kept equal by hand .- core
```

| Crate | Must not depend on | Reason |
| :--- | :--- | :--- |
| `acr-core` | `axum`, `tauri`, `clap`, starting processes | The rules can be tested alone |
| `acr-drivers` | `acr-daemon`, SQLite, Tauri | Drivers know only protocols |
| `acr-daemon` | Tauri | The daemon can run without a display |

The storage part of `acr-core` is behind the `sqlite` feature, so its tests need `--features sqlite`.

## Main files of each crate

### acr-core

| File | Content |
| :--- | :--- |
| `domain.rs` | Core types: projects, seats, kinds of CLI, approval modes |
| `runtime.rs` | States of operations, approvals, session fences |
| `approval_modes.rs` | The effect of each mode on each CLI |
| `setting_specs.rs` | All settings: scope, default, when they apply |
| `persona.rs`, `prompt_templates.rs` | Personas and the instructions that agents receive |
| `auto_wake.rs`, `cron.rs` | Times of scheduled wake-ups |
| `coins.rs` | Coin rules |
| `sqlite/` | The storage, one file for each area |

### acr-drivers

| Place | Content |
| :--- | :--- |
| `trait_def.rs` | The `AgentDriver` and `DriverSession` interfaces |
| `protocol.rs` | Shared types for requests, events and errors |
| `claude/`, `codex/`, `acp/`, `byok/` | The drivers |
| `transport.rs`, `ndjson.rs` | Pipes, limits and backpressure |
| `process.rs` | Process trees on all systems |
| `discovery.rs` | Finds the installed CLIs |

### acr-daemon

| Place | Content |
| :--- | :--- |
| `runtime_manager/` | The runtime of each agent: dispatch, approvals, resident sessions, usage |
| `scheduler.rs` | Priority queue |
| `mcp_tools/` | Tools for the room and the whiteboard |
| `companion.rs` | HTTP and WebSocket for remote access |
| `worktree.rs` | Git Worktrees |
| `coins.rs` | Minting of coins |
| `events.rs` | Events for the interface |

### Desktop shell

| File | Content |
| :--- | :--- |
| `ipc_commands.rs` | Commands that the front end can call |
| `artifact_protocol.rs` | The `acr-artifact://` protocol |
| `preview.rs` | Isolated windows for web previews |
| `updater.rs`, `tray.rs`, `window_settings.rs` | Updates, tray, window |

## Website and docs

`website/` has its own `package.json` and lockfile and uses nothing from `apps/` or `packages/`. The source of these docs is in `website/docs/`. The link at the bottom of each page opens its file.

```bash
cd website
pnpm install
pnpm dev:docs   # http://localhost:5182/docs/
pnpm build      # Website and docs together, into dist/
```
