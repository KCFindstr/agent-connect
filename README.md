# Agent Connect! Re: Code

**English** | [简体中文](./README_zh.md)

[![License: MIT](https://img.shields.io/badge/Code-MIT-blue.svg)](./LICENSE)
[![Art Packs: CC BY-NC-SA 4.0](https://img.shields.io/badge/Art%20Packs-CC%20BY--NC--SA%204.0-gold.svg)](./NOTICE.md)
[![Stack: Rust + Tauri v2 + React + Three.js](https://img.shields.io/badge/Stack-Rust%20%7C%20Tauri%20v2%20%7C%20React%20%7C%20Three.js-teal.svg)](#guild-archives-documentation)

> *"Welcome back, Guild Master! Fresh quests are pinned to the board, tea is brewing, and the whole party is already at their desks!"*

No need to wander across a dozen lonely black terminal tabs anymore! Push open the oak doors and welcome your local **Claude Code**, **Codex**, **Antigravity (`agy`)**, and **Grok** companions under one cozy 3D **Guildhouse** roof. Inside, your party works side by side at neighboring desks, claims quests from the Guild Whiteboard, trades cross-desk code reviews, and summons miniature chibi helpers to scout files and run test suites, while a local Rust heart quietly tends the hearth and wards underneath.

> [!WARNING]
> **Guild Renovation Notice (Unstable Alpha):** This Guildhouse is still in early alpha construction: furnishings, mechanisms, and pact protocols are evolving rapidly. Guild Masters are warmly invited to move in, explore, and drop feedback into the suggestion box (Issues), though life-or-death production quests are best kept elsewhere for now.

![Sunlit Fantasy Guildhouse: Afternoon sunlight streaming across oak desks while the AI party codes together](./docs/images/en-theme-fantasy.png)

> **Pure Local Sanctuary, Zero Cloud Relay:** Every companion channels the official coding CLIs already installed and signed in on your own machine. Your code scrolls, tavern chatter, and sign-in seals remain strictly inside your own domain and never pass through any third-party cloud relay.

---

## Chapter 1: Meet Today's Guildhouse Party

Inside the Guildhouse, every Git repository or local folder unfurls its own **Project Carpet**, where each companion steps up with her signature craft:

- **Claude-chan (Tome-Carrying Amber Saintess)**
  > *"By the rules, a proper greeting first, Guild Master… Tea is warm. Let me read through the architecture carefully and handle every step in good order."*
  A gentle, rule-bound mainstay you can always count on, excelling at deep architectural review, careful reasoning, and edge-case protection, complete with native file checkpoints and conversation rewind.
- **White Dragon · GPT / Codex (Cool Silver-White Dragon Senior)**
  > *"…You're here. Iced coffee is ready. Leave the builds and test suites to me; I'll call you when it's clean. …Eyes on the diff, hands off the horns."*
  The composed veteran big sister of the hall, armed with granular sandbox approvals and directly steerable collab subagent threads for tough builds and gnarly bugs.
- **Hagemi · Gemini / Antigravity (`agy`, Zero-Gravity Heterochromia Catgirl)**
  > *"Morning! Hovering at full energy and extremely ready: giant logs or UI screenshots, toss them here, nya!"*
  A lively zero-gravity multimodal catgirl who shines at visual debugging, brisk UI polish, creative brushwork, and reusable clone subagents.
- **Grok-chan (Sharp-Tongued Gothic Imp)**
  > *"Yo, Guild Master. Crown's straight and I'm listening - cut the fluff and tell me what we're building."*
  A crowned little imp who runs on her own `grok` CLI and gets straight to the point, with Plan mode, live helper subagents, and session resume.
- **Miniature Helpers on Duty!**
  Whenever a desk lead dispatches a side quest to scout files or verify tests, miniature chibi helpers pop into the hall with a soft entrance shimmer. Click any helper to watch her errand, live musings, and actions unfold; once finished, she curls up for a quiet nap (`Zzz`) ready to be roused by your next whisper until formally dismissed.

---

## Chapter 2: One Guildhouse, Three Worlds

New mood, new scenery! Dress the hall in **three complete 3D art packs & UI themes** paired with living window light (Sunlit Morning, Honey Afternoon, Lantern Evening, or following the flow of day and night): from a sun-drenched fantasy lodge and bright modern studio to a midnight neon cyberpunk loft.

| Modern Studio | Cyberpunk Loft |
| :---: | :---: |
| ![Modern Studio Guildhouse: Skyline windows, coffee bar, and cat tree](./docs/images/en-guildhouse-overview.png) | ![Cyberpunk Loft Guildhouse: Midnight neon glow and holographic desks](./docs/images/en-theme-cyberpunk.png) |

---

## Chapter 3: A Day on a Guild Quest

### Scene 01: Pin the Quest, Rally the Party
Unfold the 3-column **Guild Whiteboard** to post new quests, filter with multi-select status tags (`To do`, `In progress`, `In review`, `Blocked`, `Done`), assign cards in bulk, and pin visual preview cards right inside quest notes. The **Comms Feed** gathers `[Guild]` party discussion alongside live mirrors of Codex battle plans and Claude `TodoWrite` checklists, while **Pinned Artifacts** unfurl interactive HTML reports, charts, and diagrams inside a sealed read-only ward (`acr-artifact://` on desktop) with a one-click **Rendered / Source** flip.

![Guild Whiteboard 3-Column View: Comms Feed, Multi-Select Quest Checklist, and Sandboxed HTML Artifact Preview](./docs/images/en-artifact-preview.png)

### Scene 02: Side-by-Side Desks & Cross-Desk Patch Reviews
Press `Ctrl/Cmd+B` or tap any companion to open the **Guild Workbench** beside the 3D hall, or spread across the full screen in up to **4 resizable side-by-side desks** (remembering your scroll spot on every tab and returning to your last visited desk when one closes):

- **Clean Action Capsules:** Each companion's raw JSON incantations are neatly gathered into readable capsules for file reads, edits, terminal commands, searches, MCP calls, and helpers, with a one-click **View raw JSON** toggle whenever you want to inspect the runes.
- **Live Quest Checklists & Companion Notes:** Follow each companion's active checklist right above the message box and read clear outgoing/incoming notes whenever party members `ask` or `handoff` work across desks, free of duplicate chatter.
- **Line-by-Line & Region Patch Reviews:** Flip through per-turn or uncommitted diffs in **Changes & Artifacts**, pin notes directly onto old/new diff gutters or boxed regions of screenshots, and tap **Ask for peer review** to wave another companion over for a second look!

![Multi-Column Guild Workbench: Live Task Lists, Peer Exchanges, and Inline Diff Reviews](./docs/images/en-workbench-review.png)

### Scene 03: Quest Complete! Headpats & Secret-Base Decorating
Agents mint Guild Coins while they work: collect them from the **Coin Mint**, spend them on furniture, or celebrate a clean finish in the **Treats** tab, and agents spend their own pocket money on coffee and arcade matches. Press `Ctrl/Cmd+Shift+B` anytime to enter **Build Mode**: arrange coding desks, drawing corners, research nooks, quest bells, coffee bars, sofas, cat trees, plants, and project carpets across up to 4,096 floor tiles, rotate pieces in 4 directions (`R`), load curated floorplans, undo/redo freely, or trade JSON blueprints of your secret base.

![Build Mode: Customize desks, cozy lounge decor, and carpets across your 3D Guildhouse](./docs/images/en-build-mode.png)

---

## Chapter 4: Guild Precepts & Protective Wards

Warm tea and lively chatter aside, the Guildhouse runs on strict pacts and protective wards tended quietly beneath the floorboards by its pure Rust core:

- **Warded New Grounds (Untrusted by Default):** Every newly laid project carpet starts under an **Untrusted · Manual** ward that seals off repository hooks, MCP configs, and custom permission files (leaving the Guild Master's own global user configs untouched). Once you inspect and grant your seal of trust, unlock `Auto Workspace`, `Smart`, or single-desk `Full Control` in the 6-tab **Project Showcase**, and spin up isolated **Git Worktree** stations whenever companions work in parallel.
- **Party Strip 5h / 7d Stamina Rings:** Every active companion's portrait on the bottom party bar wears a glowing outer ring showing the tighter remaining share across her 5-hour and 7-day quota windows; hover to unfurl her themed namecard with model, live status, and remaining quota down to 2 decimals.
- **Watch Bells & Distinct Personalities (Auto-Wake & Personas):** Set watch bells for companions to wake on schedule and patrol a project, or visit the Persona Studio to pick and tailor each companion's self-title, form of address, and speaking manner; no matter how playfully or sharp-tongued a companion talks, the Guild's permission wards and approval gates never budge an inch.
- **Wayfarer's Scrying Crystal (Optional Pocket Companion & Remote PC):** Sealed off by default. When opened for journeys away from your desk, connect over trusted LAN HTTP or your own HTTPS reverse proxy: **Pocket Companion** pairs restricted mobile devices via single-use QR/link codes issued on the desktop (no global passphrase needed, stays signed in across reloads), while full **Remote PC** signs in with an Argon2id-sealed strong passphrase (8+ mixed letters and numbers) and optional **Keep me signed in**. Out-of-workspace host reads on Remote PC are guarded by a strict canonical forbidden-path roster, and headless garrison mode (`acr-daemon` + `acr companion`) is ready out of the box.
- **Guild Courier Auto-Renovations (Signed Native Updates):** The courier verifies `latest.json` scrolls on GitHub Releases with Tauri's `minisign` seal, prepares renovation bundles quietly in the background, and tucks away the SQLite WAL ledger and daemon state safely before reopening the doors.

Ready to explore every mechanism and secret passage? Open the full **[Guild Master's Handbook (User Guide)](./docs/user-guide.md)**!

---

## Moving In (Quick Start)

### Option 1: Move Right In (Prebuilt Desktop Installer)

1. Claim the latest installer for Windows or Linux from **[GitHub Releases](https://github.com/KCFindstr/agent-connect/releases)** (sealed checksums in `SHA256SUMS.txt`).
2. Step inside **Agent Connect! Re: Code** and follow the **Move-In Wizard** to check your local CLIs, lay down your first project carpet, greet your party, and exchange your first hello!

> [!NOTE]
> **First Launch on Unsigned Alpha Builds:** Early `0.2.x` installers are not yet OS code-signed. On **Windows**, choose **More info -> Run anyway** if SmartScreen prompts.

### Option 2: Raise the Timber Yourself (From Source)

Artisan tools required: **Rust** (stable), **Node.js 22+**, **pnpm 12+**, and platform Tauri v2 dependencies (see the [Artisan's Build Guide (Developer Guide)](./docs/dev-guide.md#1-prerequisites)).

```bash
git clone https://github.com/KCFindstr/agent-connect.git
cd agent-connect
pnpm install
pnpm dev
```

`pnpm dev` lights up the frontend at `http://localhost:1420`, forges the local `acr` sidecar and desktop binary, and swings open the Guildhouse window with its embedded Rust core. Just want to stroll around the 3D hall empty-handed first? Run `pnpm dev:web` to step into the zero-setup **Guild Courtyard (Demo Sandbox)**!

---

## Adventurer Roster: Recruitable CLI Companions

Install and sign in to at least one official CLI in your terminal, then tap **Check again** under **Settings -> Harnesses & Trust** to complete registration:

| Companion Pact | Official Scroll / Install | Registration Chant | Tested / Min Version | Signature Arts |
| :--- | :--- | :--- | :--- | :--- |
| **Claude Code** | [Claude Code](https://code.claude.com/docs) | `claude auth login` | `2.1.346` (min `2.1.340`) | Mid-turn steering whispers, Skills, Plan mode, conversation rewind, native file checkpoint rewind |
| **Codex** | [OpenAI Codex CLI](https://github.com/openai/codex) | `codex login` | `0.180.0-alpha.5.1` (min `0.167.0`) | Mid-turn steering whispers, Skills, Plan mode, conversation rewind, granular sandbox approvals, direct collab helper threads |
| **Antigravity (`agy`)** | [Antigravity CLI](https://www.antigravity.google/docs) | `agy acp --login` | `1.6.3` (min `1.5.26`) | Bound via ACP (`agy acp --stdio`); mid-turn steering, napping reusable clone helpers, per-turn diffs |
| **Grok** | The `grok` CLI from xAI | `grok login --oauth` | `1.0.116` (min `1.0.0`) | Bound via ACP (`grok agent stdio`); Plan mode, live helper subagents, session resume. Runs tools without asking until approvals are turned on in `~/.grok/config.toml` |

- **Shared Carpet vs. Parallel Worktree Desks:** Companions share the bound folder by default so every stroke appears right in your editor. Flip on **Use worktrees** under **Project Showcase -> Workspace & Git** whenever you want each companion in her own parallel Git worktree station.
- **Guild Master Chants (Shortcuts):** `Ctrl/Cmd+K` for the **Command Palette**, `Ctrl/Cmd+B` for the **Guild Workbench**, `Ctrl/Cmd+Shift+B` for **Build Mode**, `Ctrl/Cmd+Shift+F` to search past chronicles, and `H` for **Clear Immersion View** (full scroll in **Settings -> Shortcuts**).

---

## Guild Archives (Documentation)

| Archive Scroll | English | 简体中文 |
| :--- | :--- | :--- |
| **User Guide** (daily quests, worktrees, approval wards, pinned artifacts, Build Mode, updates, scrying access) | [`docs/user-guide.md`](./docs/user-guide.md) | [`docs/user-guide.zh-CN.md`](./docs/user-guide.zh-CN.md) |
| **Developer Guide** (workshop setup, dev & trial commands, desktop bundling, CI releases, bilingual rules, ward checklist) | [`docs/dev-guide.md`](./docs/dev-guide.md) | [`docs/dev-guide.zh-CN.md`](./docs/dev-guide.zh-CN.md) |
| **Architecture & Pact Protocols** (core daemon, 5-axis runtime, wire pacts, native approval mapping, drivers, `acr_world` MCP) | [`docs/architecture.md`](./docs/architecture.md) | [`docs/architecture.zh-CN.md`](./docs/architecture.zh-CN.md) |

---

## Roll of Honor & Licenses

- **Founding Guild Master (Author):** [@KCFindstr](https://github.com/KCFindstr) ([Guild Hall (Repository)](https://github.com/KCFindstr/agent-connect) | [Quest Board (Issues)](https://github.com/KCFindstr/agent-connect/issues))
- **Source Code Pact:** [MIT License](./LICENSE)
- **Bundled Art Packs Pact:** `CC BY-NC-SA 4.0` (see [`NOTICE.md`](./NOTICE.md) for full provenance manifests and pack boundaries)
- The GPT white dragon and DeepSeek whale maid designs come from [ZipZipPipe](https://space.bilibili.com/4168597); the DeepSeek six-view reference is from [deepseek-dafeiyu-assets](https://github.com/xiaoweigen/deepseek-dafeiyu-assets) by `xiaoweigen` (CC BY-NC-SA 4.0), adapted from the chibi character sheet in [codex-deepseek-pet](https://github.com/YunYueSama/codex-deepseek-pet) by `YunYueSama` (Attribution License 1.0, full text in [NOTICE.md](NOTICE.md#yunyuesama-attribution-license-10)). Our DeepSeek art is a modified derivative of both. Claude and Gemini draw on community designs. Our companion art adapts [CrossPet](https://github.com/lokicorvus/crosspet) references by `lokicorvus` under [CC BY-NC-SA 4.0](https://github.com/lokicorvus/crosspet/blob/main/characters/LICENSE.md).
- **Notice:** Unofficial open-source fan guild project, unaffiliated with Anthropic, OpenAI, Google, or xAI.
