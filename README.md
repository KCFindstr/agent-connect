# Agent Connect: Re:Code

A cross-platform desktop **Guildhouse Campus** for orchestrating Claude Code, Codex, ACP agents (`agy acp`, Gemini CLI, OpenCode), and BYOK models side by side, powered by a pure-Rust core daemon, Tauri v2 desktop shell, React + TypeScript UI, and a Three.js real-time 3D campus renderer.

## Architecture Overview

- **Pure Rust Core Daemon (`crates/acr-daemon`)**: Single authority owning the 5-axis runtime state machine, SQLite WAL event/ledger store, Git worktrees, private local IPC (Named Pipe / UDS), Daemon Command Registry, Approval Queue, Inter-Agent Broker, and Remote Companion server (`axum`).
- **Domain & Contracts (`crates/acr-core`)**: Strictly isolated domain models, 5-axis runtime types, SQLite WAL migrations, causal-chain anti-wake-storm types, 4 separated measurement ledgers, and policy/auth contracts.
- **Harness Drivers (`crates/acr-drivers`)**: Versioned `AgentDriver` trait, normalized protocol events/requests, capabilities manifest, and driver registry (`CodexDriver`, `ClaudeCodeDriver`, `GenericAcpDriver`, `ByokApiDriver`).
- **Stdio MCP Shim & CLI (`crates/acr-cli`)**: The `acr` binary exposing `acr mcp serve` (uniform stdio MCP shim over private local IPC) and `acr world|board|stats` subcommands.
- **Desktop Shell (`apps/desktop/src-tauri`)**: Tauri v2 wrapper with narrow IPC commands, system tray lifecycle, strict CSP, and isolated unprivileged secondary preview WebView.
- **Shared Frontend Contracts (`packages/shared-types`)**: Strict TypeScript DTOs mirroring Rust IPC, HTTP, and WebSocket contracts.
- **Frontend Web App (`apps/web`)**: Vite + React + TypeScript + Tailwind CSS + Zustand + Three.js + Lucide icons.

See [`docs/contracts.md`](./docs/contracts.md) for module boundaries, wire contracts, SQLite schema overview, and coding standards.

## Quick Start (Full Desktop Dev)

```powershell
pnpm install
pnpm dev
```

`pnpm dev` (or `npm run dev`) starts the Vite frontend on `:1420`, builds the `acr` sidecar in `target/debug/`, and launches the Tauri desktop app with the embedded Rust daemon.

## Quick Verification

```powershell
# Rust workspace
cargo check --workspace

# TypeScript / Frontend workspace
pnpm install
pnpm -r typecheck
pnpm test:web
```

## Production Desktop Build

```powershell
# 1. Build frontend bundle (apps/web/dist)
pnpm build:web

# 2. Build and place the bundled `acr` sidecar binary
pnpm build:sidecar

# 3. Package the desktop installer (requires `cargo-tauri` / `@tauri-apps/cli`)
cargo tauri build --config apps/desktop/src-tauri/tauri.bundle.conf.json
```

## Credits & Licensing

- **Author:** [KCFindstr](https://github.com/KCFindstr) ([Repository](https://github.com/KCFindstr/agent-connect) · [Issues](https://github.com/KCFindstr/agent-connect/issues))
- **Source code:** [MIT](./LICENSE)
- **Default art packs:** `CC BY-NC-SA 4.0` (see [`NOTICE.md`](./NOTICE.md) for provenance details and modular pack boundaries).
- **Character Design Credits:** Original AI Gijinka character concepts by [ZipZipPipe @ Bilibili](https://space.bilibili.com/4168597); chibi character sprite references adapted from [CrossPet](https://github.com/lokicorvus/crosspet) by `lokicorvus` (`CC BY-NC-SA 4.0`). Unofficial community project, not affiliated with Anthropic, OpenAI, or Google.
