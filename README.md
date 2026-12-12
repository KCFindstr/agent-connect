# Agent Connect! Re: Code

**English** | [简体中文](./README_zh.md)

[![License: MIT](https://img.shields.io/badge/Code-MIT-blue.svg)](./LICENSE)
[![Art Packs: CC BY-NC-SA 4.0](https://img.shields.io/badge/Art%20Packs-CC%20BY--NC--SA%204.0-gold.svg)](./NOTICE.md)
[![Stack: Rust + Tauri v2 + React + Three.js](https://img.shields.io/badge/Stack-Rust%20%7C%20Tauri%20v2%20%7C%20React%20%7C%20Three.js-teal.svg)](#documentation)

A cross-platform desktop **Guildhouse** for running **Claude Code**, **Codex**, and **Antigravity (`agy`) / ACP** coding companions side by side, powered by a local-first Rust daemon, inline tool approvals, opt-in Git worktrees, and an interactive Three.js 3D room.

> [!WARNING]
> **Unstable Alpha:** Agent Connect! Re: Code is currently an unstable alpha release. Testing and issue reports are welcome, but avoid running important or production workflows on it.

![Agent Connect! Re: Code Guildhouse Overview](./docs/images/en-guildhouse-overview.png)

> Your agents run through the coding CLIs already installed and signed in on your machine. Agent Connect! Re: Code does not upload your code or chats to any third-party cloud service.

---

## Highlights

- **Interactive 3D Guildhouse & Build Mode:** Organize repositories into **Project Pods** with three themes (**Modern Studio**, **Sunlit Fantasy**, **Cyberpunk Loft**), time-of-day lighting, customizable furniture and floor layouts (`Ctrl/Cmd+Shift+B`) with Undo/Redo and JSON import/export, plus **Zen Mode** (`H`).
- **Multi-Tab Guild Workbench:** Dock beside the 3D room (`Ctrl/Cmd+B`) or expand full-screen into up to **4 resizable split columns** with a persistent Activity Rail, live model/effort/approval pickers, inline tool approvals, multi-question cards, **Project Talk**, and **Guild Whiteboard** (Comms Feed, Quest Checklist, and Pinned Artifacts).
- **Rich Output & Interactive Reviews:** Track live CLI task lists above the composer, read directional peer agent messages, inspect turn and working-tree diffs with hunk numbers, attach line/diff-side/image-region review comments, trigger one-click **Ask for peer review**, rewind supported conversations/checkpoints, and preview sandboxed inline or pinned HTML artifacts (`acr-artifact://` on desktop).
- **Fail-Closed Workspace Trust & Guardrails:** New repositories start untrusted in `Manual` approval mode with repo hooks/MCPs isolated until reviewed. Unlock `Auto Workspace`, `Smart`, or per-seat `Full Control`, configure project custom instructions, and manage worktrees from **Project Showcase**.
- **Native In-App Auto-Updates:** Checks signed `latest.json` manifests on GitHub Releases via Tauri's native updater (`minisign` verified), with background auto-download, configurable check intervals, and one-click install & restart.
- **Optional Remote Companion, Remote PC & Headless Mode:** Disabled by default. Enable **Pocket Companion** (mobile) or full **Remote PC** (`companion:desktop`) over LAN HTTP or a user-managed HTTPS proxy with Argon2id passphrase + 6-digit QR pairing, or run headlessly via `acr-daemon` + `acr companion`.

![Guild Workbench with Live Task List, Peer Exchanges, and Inline Diff Review](./docs/images/en-workbench-review.png)

See the **[User Guide](./docs/user-guide.md)** for the full walkthrough of Project Settings, Build Mode, Artifact Previews, Window Controls, and Remote Access.

---

## Quick Start

### Install a Prebuilt Desktop Release

1. Download the latest installer for Windows, macOS, or Linux from **[GitHub Releases](https://github.com/KCFindstr/agent-connect/releases)** (checksums published in `SHA256SUMS.txt`).
2. Launch **Agent Connect! Re: Code** and complete the **Setup Wizard** to verify your CLIs, bind a project folder, pick companions, and send a test prompt.

### Run From Source

Prerequisites: **Rust** (stable), **Node.js 22+**, **pnpm 12+**, and platform Tauri v2 dependencies (see [Developer Guide](./docs/dev-guide.md#1-prerequisites)).

```bash
git clone https://github.com/KCFindstr/agent-connect.git
cd agent-connect
pnpm install
pnpm dev
```

`pnpm dev` starts Vite on `http://localhost:1420`, builds the local `acr` CLI sidecar, and launches the Tauri desktop app with the embedded Rust daemon. To explore the UI in a browser without starting the daemon, run `pnpm dev:web` for the local **Demo Sandbox**.

---

## Connecting Your Coding CLIs

Install and sign in to at least one official CLI in your terminal, then click **Check again** in **Settings -> Harnesses & Trust**:

| Companion Harness | Install / Docs | Sign-In Command | Notes |
| :--- | :--- | :--- | :--- |
| **Claude Code** | [Claude Code](https://code.claude.com/docs) | `claude auth login` | Skills, plan mode, conversation rewind, native file checkpoint rewind |
| **Codex** | [OpenAI Codex CLI](https://github.com/openai/codex) | `codex login` | Skills, plan mode, conversation rewind, granular sandbox approvals, direct collab subagent threads |
| **Antigravity (`agy`)** | [Antigravity CLI](https://www.antigravity.google/docs) | `agy acp --login` | Connects over ACP (`agy acp --stdio`); mid-turn steering and per-turn diffs |

- **Workspaces & Git Worktrees:** Agents share the bound project folder by default so edits appear immediately in your editor. Enable **Use worktrees** in **Project Showcase -> Workspace & Git** when you want isolated per-seat Git worktrees (if Git cannot create one, the additional turn fails with an explanation; turning this off preserves existing worktrees).
- **Keyboard Shortcuts:** Press `Ctrl/Cmd+K` anytime for the **Command Palette**, or view all bindings in **Settings -> Shortcuts**.

---

## Documentation

| Document | English | 简体中文 |
| :--- | :--- | :--- |
| **User Guide** (workflows, worktrees, approvals, artifacts, Build Mode, updates, Remote Companion/PC) | [`docs/user-guide.md`](./docs/user-guide.md) | [`docs/user-guide.zh-CN.md`](./docs/user-guide.zh-CN.md) |
| **Developer Guide** (setup, commands, testing, packaging, CI releases, i18n, security checklist) | [`docs/dev-guide.md`](./docs/dev-guide.md) | [`docs/dev-guide.zh-CN.md`](./docs/dev-guide.zh-CN.md) |
| **Architecture & Driver Protocols** (daemon, 5-axis runtime, wire conventions, native approval policy, drivers, `acr_world` MCP) | [`docs/architecture.md`](./docs/architecture.md) | [`docs/architecture.zh-CN.md`](./docs/architecture.zh-CN.md) |

---

## Credits & Licensing

- **Author:** [@KCFindstr](https://github.com/KCFindstr) ([Repository](https://github.com/KCFindstr/agent-connect) | [Issues](https://github.com/KCFindstr/agent-connect/issues))
- **Source Code:** [MIT License](./LICENSE)
- **Bundled Art Packs:** `CC BY-NC-SA 4.0` (see [`NOTICE.md`](./NOTICE.md) for provenance manifests and pack boundaries)
- **Character Design Credits:** Original AI Gijinka concepts by **[ZipZipPipe](https://space.bilibili.com/4168597)** (Bilibili UID `4168597`); chibi sprite references adapted from **[CrossPet](https://github.com/lokicorvus/crosspet)** by `lokicorvus` (`CC BY-NC-SA 4.0`).
- **Disclaimer:** Unofficial open-source community project. Not affiliated with Anthropic, OpenAI, or Google.
