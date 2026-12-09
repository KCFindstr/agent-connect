# Agent Connect! Re: Code

**English** | [简体中文](./README_zh.md)

[![License: MIT](https://img.shields.io/badge/Code-MIT-blue.svg)](./LICENSE)
[![Art Packs: CC BY-NC-SA 4.0](https://img.shields.io/badge/Art%20Packs-CC%20BY--NC--SA%204.0-gold.svg)](./NOTICE.md)
[![Stack: Rust + Tauri v2 + React + Three.js](https://img.shields.io/badge/Stack-Rust%20%7C%20Tauri%20v2%20%7C%20React%20%7C%20Three.js-teal.svg)](#documentation)

A cross-platform desktop **Guildhouse** for orchestrating **Claude Code**, **Codex**, and **Antigravity (`agy`) / ACP** coding companions side by side, powered by a local-first Rust daemon, isolated Git worktrees, inline tool approvals, and an interactive Three.js 3D room.

> [!WARNING]
> **Unstable Alpha:** Agent Connect! Re: Code is currently an unstable alpha release. You are welcome to install, test, and report issues, but please avoid running important or production workflows on it.

![Agent Connect! Re: Code Guildhouse Overview](./docs/images/en-guildhouse-overview.png)

> Your agents run through the coding CLIs already installed and signed in on your computer. Nothing is uploaded to a third-party cloud service by Agent Connect! Re: Code.

---

## Highlights & Feature Showcase

### Interactive 3D Guildhouse

Organize repositories as **Project Pods** on customizable carpets, watch companions walk between desks, whiteboards, and lounges as they work, and monitor live status, speech bubbles, context fill, and quota windows at a glance.

- **Three Themes & Scene Packs:** Modern Studio, Sunlit Fantasy, and Cyberpunk Loft, paired with Morning, Afternoon, Lantern Evening, or Auto time-of-day lighting.
- **Party Strip & Quick Prompt (`/`):** Jump straight to any companion (`Ctrl/Cmd+1-9`), send quick prompts or `@mentions`, and open **Project Talk** for multi-agent discussions.
- **Zen Mode (`H`):** Hide the HUD for an unobstructed view of your Guildhouse while keeping pending approval alerts visible.

### Multi-Tab Guild Workbench, Split Columns & Inline Approvals

Click any companion (or right-click a character on the campus to jump straight to a pane) to open the **Guild Workbench** docked beside the 3D Guildhouse, or expand it full-screen into up to **4 resizable split columns** with a persistent **Activity Rail**.

![Guild Workbench Split View with Chat, Inline Approvals, and Diff Changes](./docs/images/en-inspector-split.png)

- **Multi-Tab Workspace:** Open multiple companions, **Project Talk**, **Guild Whiteboard**, **Activity**, or **File / Artifact Viewers** side by side. Right-click any tab to **Duplicate Tab**, **Split Right**, or drag tabs across columns; configure the default character click tab in **Settings -> Appearance & Audio**.
- **One-Row Seat Switcher & Live Controls:** Switch between **Conversation**, **Profile**, **Subagents**, **Changes & Artifacts**, and **Reward** from a compact single-row header, and switch models, reasoning effort, or approval modes directly from the composer footer.
- **Inline Approvals:** Review full commands and file edits directly inside the chat timeline and answer multi-question interactive cards without leaving context.
- **Per-Turn Diff Review & Rewind:** Inspect file-by-file diffs by turn or uncommitted working tree, trigger **Ask for peer review** in one click, and rewind conversations or supported file checkpoints.

### Rich Output, Live Task Lists & Interactive Code/Diff Reviews

Watch each companion's progress clearly and leave surgical review feedback right on diffs, source files, and images before sending comments back to any agent in the project.

![Guild Workbench with Live Task List, Peer Exchange Arrows, and Inline Diff Review](./docs/images/en-workbench-review.png)

- **Live CLI Task Lists:** When Claude Code, Codex, or ACP companions emit plans or to-do updates, an expandable progress bar appears right above the composer showing completed, active, and upcoming steps.
- **Directional Peer Exchanges:** Agent-to-agent messages display clear outgoing (`Message to`) and incoming (`Message from`) direction cards alongside tool executions and hunk-numbered diffs.
- **Seamless Inline HTML & Rich Markdown:** Agents can embed interactive visualizations via `html-artifact` code blocks that blend directly into the chat flow (with hover controls to open in a tab or pin to the Whiteboard), plus syntax-highlighted code blocks, clickable workspace file links, and `#`/`@` artifact mentions.
- **Line, Diff & Image Region Reviews:** Click or drag line gutters (preserving Old vs. New diff sides), highlight substrings, or draw regions on images to attach review comments. Comments group into expandable per-file draft chips, support **Send first batch** for oversized reviews, and work alongside desktop **Open with default app** and **Show in folder** actions.

### Guild Whiteboard & Pinned Artifact Previews

Open a project's **Guild Whiteboard** as a docked or full-screen 3-column Workbench tab combining the **Comms Feed** (with live read-only mirrors of agent plans), **Quest Checklist**, and **Pinned Artifacts**.

![Guild Whiteboard 3-Column View with Sandboxed HTML Artifact Preview](./docs/images/en-artifact-preview.png)

- Supports **Markdown**, **code / plain text**, **images**, **video**, **audio**, and **sandboxed HTML** previews (`sandbox="allow-scripts"`, `referrerPolicy="no-referrer"`, defense-in-depth CSP, and a **Rendered / Source** toggle).
- Every artifact card supports inline preview, **1-click Full screen**, **@ Mention in chat**, and opening in a dedicated **Artifact Viewer** tab.

### 6-Tab Project Settings (Project Showcase)

Manage each repository's identity, Git worktrees, trust guardrails, automation instructions, and harnesses from one unified **Project Showcase** dialog.

![Project Showcase with 6-Tab Project Settings](./docs/images/en-project-settings.png)

- **Workspace & Git:** Configure repository binding, worktree base branch, branch prefix, auto-cleanup on removal, and one-click pruning of stale worktrees.
- **Permissions & Guardrails:** Every repository starts untrusted in `Manual` mode. Review detected project hooks, MCP servers, and instruction files before unlocking `Auto Workspace`, `Smart`, or per-seat `Full Control`, and set a project-wide default autonomy mode inherited by new companions.
- **Collaboration & Automation:** Author project **Custom Instructions** in Markdown, assign a **Chief of Staff** coordinator for **Project Talk** routing, tune swarm settings, or **Shelve / Restore** inactive projects under **Danger Zone**.

### Build Mode & Room Customization

Enter **Build Mode** (`Ctrl/Cmd+Shift+B`) to furnish your Guildhouse like a studio: place Coding Desks, Browser Bays, Drawing Corners, Research Nooks, Guild Whiteboards, Quest Bells, Project Carpets, and lounge decor.

![Build Mode Furniture Catalog and Room Customization](./docs/images/en-build-mode.png)

- Rotate or flip furniture (`R`), paint floor tiles, grow or shrink the room up to 4,096 tiles, apply curated **Room Presets**, or export and import layouts as JSON with full **Undo / Redo** (`Ctrl/Cmd+Z`, `Ctrl/Cmd+Y`).

### Window Controls, Appearance & In-App Updates

Tune every visual and desktop behavior inside **Guildhouse Settings** (`Ctrl/Cmd+,`):

![Guildhouse Settings: Themes, Graphics, and Window Controls](./docs/images/en-settings-appearance.png)

- **Display & Window Controls:** Freely resize the desktop window down to safe minimum bounds (`960x600`, persisted across restarts with multi-monitor clamping), toggle **Native Fullscreen** (`F11` / `Ctrl+Cmd+F` or in **Settings -> Appearance & Audio -> Window**), scale the interface (`80%` to `150%`), choose the default character click tab, and pick High / Balanced / GPU Saver frame pacing.
- **Audio & Background Alerts:** Optional theme-matched ambient soundscapes, per-event chimes, background desktop notifications, and Windows AC Keep-Awake while turns run.
- **Automatic Update Checks:** On startup (configurable), the desktop app checks GitHub Releases for newer versions and surfaces a clickable **`Update vX.Y.Z`** HUD indicator that opens **Settings -> About**, where you can inspect release notes, check manually, and open validated GitHub Release download links (with `SHA256SUMS.txt` published alongside each release for installer checksum verification).

![Guildhouse Settings: About, Version Info, and Updates](./docs/images/en-settings-about.png)

### Optional Remote Companion

Monitor active companions, answer approvals, send prompts, and stop runaway agent chains from your phone when away from your desk.

- **Off by default.** Enable Companion for HTTP access on your local network (auto-detects your private LAN IPv4 and picks an available port starting at `41732`, with custom address and user-managed HTTPS proxy/tunnel support, plus a **Restart now** button in Settings).
- Protected by an **Argon2id passphrase**, time-limited **QR + 6-digit device pairing**, automatic session resume across browser refreshes, granular **remote approval policies** (`Read & stop only`, `Low & medium risk only`, or `Allow all`), and instant **Sign out** / per-device server revocation.

---

## Quick Start

### Option 1: Install a Prebuilt Desktop Release

1. Download the latest installer for Windows, macOS, or Linux from **[GitHub Releases](https://github.com/KCFindstr/agent-connect/releases)**.
2. Launch **Agent Connect! Re: Code**.
3. Follow the 3-minute **Setup Wizard** to verify your installed coding CLIs, pick a project folder, assign companions and personas, and send a test prompt.

### Option 2: Run From Source

Prerequisites: **Rust** (stable toolchain), **Node.js 22+**, **pnpm 12+**, and platform Tauri v2 dependencies (see [Developer Guide](./docs/dev-guide.md#1-prerequisites)).

```bash
git clone https://github.com/KCFindstr/agent-connect.git
cd agent-connect
pnpm install
pnpm dev
```

`pnpm dev` starts the Vite frontend on `http://localhost:1420`, builds the local `acr` CLI sidecar, and launches the Tauri desktop app with the embedded Rust daemon.

> Want to explore the UI in a browser without starting the Rust daemon? Run `pnpm dev:web` and open `http://localhost:1420` to try the built-in **Demo Sandbox** (all simulated locally in the browser).

---

## Connecting Your Coding CLIs

Agent Connect! Re: Code orchestrates the official coding CLIs already installed on your machine using your own accounts. Install at least one CLI and sign in from a terminal, then click **Check again** in **Settings -> Harnesses & Trust** (or during Setup):

| Companion Harness | Install / Docs | Sign-In Command | Notes |
| :--- | :--- | :--- | :--- |
| **Claude Code** | [Claude Code](https://code.claude.com/docs) | `claude auth login` | Supports skills, plan mode, conversation rewind, and native file checkpoint rewind |
| **Codex** | [OpenAI Codex CLI](https://github.com/openai/codex) | `codex login` | Supports skills, plan mode, conversation rewind, granular sandbox approvals, and direct collab subagent threads |
| **Antigravity (`agy`)** | [Antigravity CLI](https://www.antigravity.google/docs) | `agy acp --login` | Connects over ACP (`agy acp --stdio`); supports mid-turn steering and per-turn diff reporting |

### Isolated Workspaces & Git Worktrees

- When a single agent works in a Git repository, it works directly in the repository folder.
- When additional agents join the same project, the daemon automatically creates dedicated Git worktrees (customizable base branch and prefix in **Project Showcase -> Workspace & Git**, defaulting to `acr/<seat>` under `<data-dir>/worktrees/`) so parallel companions never overwrite each other's uncommitted changes.
- Non-Git folders (or repositories with unsupported Git configs) automatically serialize turns in a safe queue.

---

## Keyboard Shortcuts

Press `Ctrl/Cmd+K` anytime to open the **Command Palette**, or view all shortcuts in **Settings -> Shortcuts**.

| Scope | Action | Shortcut (Windows/Linux / macOS) |
| :--- | :--- | :--- |
| **Everywhere** | Command Palette | `Ctrl+K` / `Cmd+K` (or `Ctrl/Cmd+Shift+P`, `F1`) |
| **Everywhere** | Search History | `Ctrl+Shift+F` / `Cmd+Shift+F` (or `Ctrl/Cmd+F`) |
| **Everywhere** | Open Settings | `Ctrl+,` / `Cmd+,` |
| **Everywhere** | Toggle Guild Workbench / Inspector | `Ctrl+B` / `Cmd+B` |
| **Everywhere** | Open 1st to 9th Companion | `Ctrl+1..9` / `Cmd+1..9` |
| **Everywhere** | Toggle Guild Activity | `Ctrl+J` / `Cmd+J` |
| **Everywhere** | Toggle Quick Prompt | ``Ctrl+` `` / ``Cmd+` `` |
| **Everywhere** | Toggle Build Mode | `Ctrl+Shift+B` / `Cmd+Shift+B` |
| **Everywhere** | Interface Scale / Reset | `Ctrl+=` / `Ctrl+-` / `Ctrl+0` (`Cmd` on macOS) |
| **Everywhere** | Toggle Native Fullscreen *(Desktop)* | `F11` / `Ctrl+Cmd+F` |
| **Guildhouse** | Open Quick Prompt | `/` |
| **Guildhouse** | Toggle Zen Mode (hide HUD) | `H` (`Esc` to exit) |
| **Guildhouse** | Pan / Zoom / Drag Camera | `WASD` or Arrow keys / `+` `-` / Hold `Space` |
| **Build Mode** | Rotate / Undo / Redo / Cancel | `R` / `Ctrl+Z` / `Ctrl+Y` (`Ctrl+Shift+Z`) / `Esc` |
| **Chat** | Send / New Line | `Enter` / `Shift+Enter` (configurable in Settings) |

---

## Documentation

| Document | English | 简体中文 |
| :--- | :--- | :--- |
| **User Guide** (workflows, worktrees, approvals, artifacts, layout, Remote Companion, troubleshooting) | [`docs/user-guide.md`](./docs/user-guide.md) | [`docs/user-guide.zh-CN.md`](./docs/user-guide.zh-CN.md) |
| **Developer Guide** (setup, commands, testing, packaging, CI releases, i18n, security checklist) | [`docs/dev-guide.md`](./docs/dev-guide.md) | [`docs/dev-guide.zh-CN.md`](./docs/dev-guide.zh-CN.md) |
| **Architecture & Driver Protocols** (daemon, 5-axis runtime, Claude/Codex/ACP drivers, `acr_world` MCP) | [`docs/architecture.md`](./docs/architecture.md) | [`docs/architecture.zh-CN.md`](./docs/architecture.zh-CN.md) |
| **Wire Contracts & Native Policy Reference** (IPC, HTTP/WS, SQLite schema, approval bindings) | [`docs/contracts.md`](./docs/contracts.md) | - |

---

## Credits & Licensing

- **Author:** [@KCFindstr](https://github.com/KCFindstr) ([Repository](https://github.com/KCFindstr/agent-connect) | [Issues](https://github.com/KCFindstr/agent-connect/issues))
- **Source Code:** [MIT License](./LICENSE)
- **Bundled Art Packs:** `CC BY-NC-SA 4.0` (see [`NOTICE.md`](./NOTICE.md) for full provenance manifests and pack boundaries)
- **Character Design Credits:**
  - Original AI Gijinka character concepts by **[ZipZipPipe](https://space.bilibili.com/4168597)** on Bilibili (UID `4168597`).
  - Chibi character sprite references adapted from **[CrossPet](https://github.com/lokicorvus/crosspet)** by `lokicorvus` (`CC BY-NC-SA 4.0`).
- **Disclaimer:** Unofficial open-source community project. Not affiliated with Anthropic, OpenAI, or Google.
