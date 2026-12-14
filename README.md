# Agent Connect! Re: Code

**English** | [简体中文](./README_zh.md)

[![License: MIT](https://img.shields.io/badge/Code-MIT-blue.svg)](./LICENSE)
[![Art Packs: CC BY-NC-SA 4.0](https://img.shields.io/badge/Art%20Packs-CC%20BY--NC--SA%204.0-gold.svg)](./NOTICE.md)
[![Stack: Rust + Tauri v2 + React + Three.js](https://img.shields.io/badge/Stack-Rust%20%7C%20Tauri%20v2%20%7C%20React%20%7C%20Three.js-teal.svg)](#guild-archives-documentation)

> *"Welcome back, Guild Master! Fresh quests are pinned to the board, tea is brewing, and the whole party is already at their desks!"*

Tired of juggling a dozen faceless black terminal tabs? Push open the door to a cozy 3D **Guildhouse** where your local **Claude Code**, **Codex**, and **Antigravity (`agy`) / ACP** coding CLIs come alive as an anime-inspired party of AI girls. They code side by side at neighboring desks, claim tasks on the Guild Whiteboard, send code reviews to one another, and summon miniature chibi subagents to scout files and run tests, all powered underneath by a local-first Rust daemon.

> [!WARNING]
> **Unstable Alpha:** Agent Connect! Re: Code is currently an early, unstable alpha release. Features, UI layouts, and driver protocols are evolving rapidly. Testing and bug reports are warmly welcomed, but please avoid running critical or production workflows on it.

![Sunlit Fantasy Guildhouse: Afternoon sunlight streaming across oak desks while the AI party codes together](./docs/images/en-theme-fantasy.png)

> **100% Local-First, Zero Cloud Middleman:** Every companion runs directly through the official coding CLIs already installed and signed in on your own machine. Your code, chats, and credentials never leave your host for any third-party cloud service.

---

## Chapter 1: Meet Today's Guildhouse Party

Inside the Guildhouse, every Git repository or local folder claims its own **Project Carpet**, and each model family steps in with her own specialty:

- **Claude (Warm Amber Saintess)**
  > *"May clarity and order bless this refactor. Before we touch a single file, let me inspect the architecture and safeguard every edge case."*
  A gentle yet unwavering guardian of clean design, deep code reviews, and security boundaries, complete with native file checkpoints and conversation rewind.
- **GPT / Codex (Silver-White Dragon Verifier)**
  > *"Leave the heavy builds and test suites to me. No flaky patch slips past this sandbox."*
  Your relentless builder and verifier with granular sandbox approvals and directly steerable native collab subagent threads.
- **Gemini / Antigravity (`agy`, Starry Heterochromia Catgirl)**
  > *"Giant traces? UI screenshots? Ooh, pass them here! Tail up, zooming right into the fix!"*
  High-energy multimodal troubleshooter who excels at trace/screenshot debugging, rapid UI polish, and reusable async subagents.
- **Chibi Subagents on Duty!**
  Whenever a lead delegates a deep file audit or verification pass, miniature chibi helpers pop into the room with smooth entrance animations. Click any subagent to watch her assigned mission, live thinking, and tool calls stream in real time; when she finishes, she curls up in idle standby (`Zzz`) ready to be woken again by a follow-up message until explicitly dismissed.

---

## Chapter 2: One Guildhouse, Three Worlds

New mood, new scenery! Swap across **three complete 3D art packs & UI skins** with time-of-day lighting (Sunlit Morning, Honey Afternoon, Lantern Evening, or Auto): from a sun-drenched fantasy guild hall and bright modern studio to a midnight neon cyberpunk loft.

| Modern Studio | Cyberpunk Loft |
| :---: | :---: |
| ![Modern Studio Guildhouse: Skyline windows, coffee bar, and cat tree](./docs/images/en-guildhouse-overview.png) | ![Cyberpunk Loft Guildhouse: Midnight neon glow and holographic desks](./docs/images/en-theme-cyberpunk.png) |

---

## Chapter 3: A Day on a Guild Quest

### Scene 01: Pin the Quest, Rally the Party
Open the 3-column **Guild Whiteboard** to post new quests, slice through work with multi-select status filters (`To do`, `In progress`, `In review`, `Blocked`, `Done`), bulk-update cards, and embed visual attachment cards right inside task descriptions. The **Comms Feed** gathers `[Guild]` team chat alongside live read-only mirrors of Codex plans and Claude `TodoWrite` lists, while **Pinned Artifacts** render interactive HTML reports, charts, and diagrams safely inside an isolated sandbox (`acr-artifact://` on desktop) with a one-click **Rendered / Source** toggle.

![Guild Whiteboard 3-Column View: Comms Feed, Multi-Select Quest Checklist, and Sandboxed HTML Artifact Preview](./docs/images/en-artifact-preview.png)

### Scene 02: Split-Screen Teamwork & Surgical Code Reviews
Press `Ctrl/Cmd+B` or click any companion to dock the **Guild Workbench** beside the 3D room, or expand full-screen into up to **4 resizable split columns** with preserved per-tab scroll positions and MRU tab close history:

- **Human-Readable Semantic Tool Pills:** Per-CLI backend parsers transform raw JSON tool payloads into crisp, compact pills for file reads, edits, shell commands, searches, MCP calls, and subagents, while keeping a one-click **View raw JSON** switch.
- **Live Task Bars & Directional Peer Exchanges:** Follow each companion's active plan right above the composer and read clean outgoing/incoming cards whenever teammates `ask` or `handoff` work to each other without noisy duplicate tool cards.
- **Line, Diff-Side & Image-Region Reviews:** Inspect per-turn and uncommitted diffs with hunk numbers, attach comments to old/new diff lines or boxed regions on screenshots, and click **Ask for peer review** to invite another companion to double-check a patch.

![Multi-Column Guild Workbench: Live Task Lists, Peer Exchanges, and Inline Diff Reviews](./docs/images/en-workbench-review.png)

### Scene 03: Quest Complete! Headpats & Secret-Base Decorating
Celebrate clean merges in the **Reward** tab with treats and headpats to earn Guild Coins and track career stats. Hit `Ctrl/Cmd+Shift+B` anytime to enter **Build Mode**: arrange coding desks, drawing corners, research nooks, quest bells, coffee bars, sofas, cat trees, plants, and project carpets across up to 4,096 floor tiles, rotate pieces in 4 directions (`R`), load presets, undo/redo freely, or share JSON room layouts.

![Build Mode: Customize desks, cozy lounge decor, and carpets across your 3D Guildhouse](./docs/images/en-build-mode.png)

---

## Guild Rules: Cute Outside, Ironclad Rust Inside

Beneath the cozy anime aesthetic sits a security-first Rust core daemon:

- **Fail-Closed Workspace Trust:** Every newly bound folder starts **Untrusted** in `Manual` approval mode with repo hooks, MCP configs, and custom permissions isolated (your own global user configs stay untouched). After reviewing and trusting a repository, unlock `Auto Workspace`, `Smart`, or per-seat `Full Control` in the 6-tab **Project Showcase**, and opt into isolated per-seat **Git Worktrees** whenever you want parallel branches.
- **5h / 7d Remaining Quota Rings:** Each portrait on the bottom party strip displays an outer ring tracking the lower remaining percentage across 5-hour and 7-day quota windows; hover to pop up a themed card with exact remaining quotas (up to 2 decimals), model, and status.
- **Scheduled Auto-Wakes & Custom Personas:** Schedule built-in or custom check-in intervals and craft playful character voices; personas shape tone only and **never** weaken permissions or approval gates.
- **Optional Remote Access (Pocket Companion & Remote PC):** Disabled by default. Enable over trusted LAN HTTP or your own HTTPS reverse proxy with an Argon2id-hashed passphrase (8+ letters and numbers), a **Keep me signed in** option, and permanent high-contrast QR codes (`Pocket Companion` mobile view vs full `Remote PC`). Remote PC host-file reads outside the workspace pass through a strict canonical sensitive-path blocklist. Headless server mode (`acr-daemon` + `acr companion`) is built in too.
- **Signed Native Auto-Updates:** Verifies `latest.json` manifests on GitHub Releases with Tauri's `minisign` updater, downloads quietly in the background, and shuts down the daemon and SQLite WAL gracefully before restarting.

Ready for the full spellbook? Check out the **[User Guide](./docs/user-guide.md)**!

---

## Quick Start

### Option 1: Install a Prebuilt Desktop Release

1. Grab the latest installer for Windows, macOS, or Linux from **[GitHub Releases](https://github.com/KCFindstr/agent-connect/releases)** (checksums published in `SHA256SUMS.txt`).
2. Launch **Agent Connect! Re: Code** and walk through the **Setup Wizard** to verify your CLIs, bind your first project folder, greet your companions, and send a test prompt.

### Option 2: Build the Guildhouse From Source

Prerequisites: **Rust** (stable), **Node.js 22+**, **pnpm 12+**, and platform Tauri v2 dependencies (see [Developer Guide](./docs/dev-guide.md#1-prerequisites)).

```bash
git clone https://github.com/KCFindstr/agent-connect.git
cd agent-connect
pnpm install
pnpm dev
```

`pnpm dev` starts Vite on `http://localhost:1420`, builds the local `acr` CLI sidecar and desktop binary, and opens the Tauri window with the embedded Rust daemon. Just want to tour the 3D Guildhouse in a browser first with zero setup? Run `pnpm dev:web` to launch the built-in **Demo Sandbox**!

---

## Recruitable Coding CLIs

Install and sign in to at least one official CLI in your terminal, then click **Check again** in **Settings -> Harnesses & Trust**:

| Companion Harness | Install / Docs | Sign-In Command | Tested / Min Version | Signature Abilities |
| :--- | :--- | :--- | :--- | :--- |
| **Claude Code** | [Claude Code](https://code.claude.com/docs) | `claude auth login` | `2.1.346` (min `2.1.340`) | Mid-turn steering, Skills, Plan mode, conversation rewind, native file checkpoint rewind |
| **Codex** | [OpenAI Codex CLI](https://github.com/openai/codex) | `codex login` | `0.177.1` (min `0.167.0`) | Mid-turn steering, Skills, Plan mode, conversation rewind, granular sandbox approvals, direct collab subagent threads |
| **Antigravity (`agy`)** | [Antigravity CLI](https://www.antigravity.google/docs) | `agy acp --login` | `1.5.30` (min `1.5.26`) | Connects over ACP (`agy acp --stdio`); mid-turn steering, reusable sleeping subagents, per-turn diffs |

- **Shared Folder vs. Separate Worktrees:** Companions share the bound folder by default so edits appear right in your editor. Enable **Use worktrees** under **Project Showcase -> Workspace & Git** whenever you want isolated per-seat Git worktrees.
- **Quick Spells (Shortcuts):** `Ctrl/Cmd+K` for the **Command Palette**, `Ctrl/Cmd+B` for the **Guild Workbench**, `Ctrl/Cmd+Shift+B` for **Build Mode**, `Ctrl/Cmd+Shift+F` for full-history search, and `H` for **Zen Mode** (full list in **Settings -> Shortcuts**).

---

## Guild Archives (Documentation)

| Document | English | 简体中文 |
| :--- | :--- | :--- |
| **User Guide** (workflows, worktrees, approvals, artifacts, Build Mode, updates, Remote Access) | [`docs/user-guide.md`](./docs/user-guide.md) | [`docs/user-guide.zh-CN.md`](./docs/user-guide.zh-CN.md) |
| **Developer Guide** (setup, commands, testing, packaging, CI releases, i18n, security checklist) | [`docs/dev-guide.md`](./docs/dev-guide.md) | [`docs/dev-guide.zh-CN.md`](./docs/dev-guide.zh-CN.md) |
| **Architecture & Driver Protocols** (daemon, 5-axis runtime, wire conventions, native approval policy, drivers, `acr_world` MCP) | [`docs/architecture.md`](./docs/architecture.md) | [`docs/architecture.zh-CN.md`](./docs/architecture.zh-CN.md) |

---

## Credits & Licensing

- **Author:** [@KCFindstr](https://github.com/KCFindstr) ([Repository](https://github.com/KCFindstr/agent-connect) | [Issues](https://github.com/KCFindstr/agent-connect/issues))
- **Source Code:** [MIT License](./LICENSE)
- **Bundled Art Packs:** `CC BY-NC-SA 4.0` (see [`NOTICE.md`](./NOTICE.md) for provenance manifests and pack boundaries)
- **Character Design Credits:** Original AI Gijinka concepts by **[ZipZipPipe](https://space.bilibili.com/4168597)** (Bilibili UID `4168597`); chibi sprite references adapted from **[CrossPet](https://github.com/lokicorvus/crosspet)** by `lokicorvus` (`CC BY-NC-SA 4.0`).
- **Disclaimer:** Unofficial open-source community project. Not affiliated with Anthropic, OpenAI, or Google.
