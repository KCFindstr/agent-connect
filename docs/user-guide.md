# Agent Connect! Re: Code User Guide

**English** | [简体中文](./user-guide.zh-CN.md) | [Back to README](../README.md)

This guide covers every desktop workflow in **Agent Connect! Re: Code**, from first-run CLI setup, 6-tab Project Settings, and Git worktrees to the multi-tab Guild Workbench, interactive diff/image reviews, Live Task Lists, seamless inline HTML artifacts, Build Mode customization, window controls, auto-updates, Remote Companion, and troubleshooting.

---

## Table of Contents

1. [Getting Started & Setup Wizard](#1-getting-started--setup-wizard)
2. [Navigating the Guildhouse](#2-navigating-the-guildhouse)
3. [Projects, Workspaces & Git Worktrees](#3-projects-workspaces--git-worktrees)
4. [Managing Companions, Personas & Teamwork](#4-managing-companions-personas--teamwork)
5. [Workspace Trust & Approval Modes](#5-workspace-trust--approval-modes)
6. [Guild Workbench, Rich Output, Diff Reviews & Artifacts](#6-guild-workbench-rich-output-diff-reviews--artifacts)
7. [Build Mode & Room Customization](#7-build-mode--room-customization)
8. [Appearance, Window Controls, Audio & Notifications](#8-appearance-window-controls-audio--notifications)
9. [Automatic Updates & Version Info](#9-automatic-updates--version-info)
10. [Remote Companion & Remote PC Access](#10-remote-companion--remote-pc-access)
11. [Keyboard Shortcuts](#11-keyboard-shortcuts)
12. [Data, Backups & Troubleshooting](#12-data-backups--troubleshooting)

---

## 1. Getting Started & Setup Wizard

Agent Connect! Re: Code runs your local coding CLIs (**Claude Code**, **Codex**, and **Antigravity (`agy`) / ACP**) inside a unified desktop Guildhouse. You only need one working CLI to begin.

### Step 1: Install and Sign In to Your CLIs

Run the sign-in command for each CLI you want to use in a terminal:

- **Claude Code:** `claude auth login`
- **Codex:** `codex login`
- **Antigravity (`agy`):** `agy acp --login`

### Step 2: Run the Setup Wizard

On first launch (or anytime from **Settings -> Harnesses & Trust -> Run setup**), the Setup Wizard walks you through:

1. **Welcome:** Choose your language (`English` or `简体中文`) and Guild Theme.
2. **Your CLIs:** Checks which CLIs are installed, signed in, and healthy. If a CLI is signed out, copy its sign-in command directly from the card, sign in, and click **Check again**.
   Use **Locate CLI…** for a custom installation. You can change the saved path or choose **Use auto-detect** later under **Settings → Harnesses & Trust**.
3. **Project:** Bind a Project Pod to a local folder (Git repository or plain directory).
4. **Agents & Personas:** Pick starting models, thinking levels (reasoning effort), and optional character personas.
5. **Safety:** Keep the repository untrusted in `Manual` mode or review its hooks/MCP servers/instructions to trust it.
6. **Test Prompt:** Send a read-only hello prompt through the real CLI to confirm everything responds cleanly. The wizard shows **Queued** while waiting, streams the live reply from the matching test turn, reports pre-send errors for retry, and summarizes the actual result (or **Skipped**) on the finish screen.

---

## 2. Navigating the Guildhouse

![Agent Connect! Re: Code Guildhouse Overview](./images/en-guildhouse-overview.png)

### HUD Layout

- **Top-left (Guild Crest):** Connection status (`Daemon`, `Companion`, or `Demo`), pending approval badge, language switcher, and quick lighting mood selector.
- **Top-right (Orb Cluster):** Quick access to **Guild Activity** (`Ctrl/Cmd+J`), **Project Showcase**, **Guild Whiteboard**, **Build Mode** (`Ctrl/Cmd+Shift+B`), **Treasury & Stats**, and **Settings** (`Ctrl/Cmd+,`).
- **Bottom-center (Party Strip & Quick Prompt):** Live portrait cards for every companion showing active state, context fill, or quota window. Click a companion to open them in the **Guild Workbench** (or right-click a character on the campus to jump directly to Conversation, Profile, Subagents, Changes & Artifacts, or Reward), drag a portrait onto a campus station to reassign them, or press `/` to expand the **Quick Prompt** bar with `@mentions`, Project Talk routing, and starter templates.
- **Bottom-right (Minimap):** Click or drag across the minimap to pan the 3D camera smoothly.
- **Camera Controls:** Drag or right-drag to pan, scroll or pinch to zoom, use `WASD` or Arrow keys to pan, `+`/`-` to zoom, or hold `Space` while dragging.
- **Zen Mode (`H`):** Hides all chrome so you can watch the Guildhouse unobstructed. Pending approvals still surface a compact pill; press `H` or `Esc` to restore the HUD.

### Command Palette & History Search

- Press **`Ctrl/Cmd+K`** (or `Ctrl/Cmd+Shift+P` / `F1`) to open the **Command Palette** and jump to any companion, project, modal, theme, or action.
- Press **`Ctrl/Cmd+Shift+F`** (or `Ctrl/Cmd+F`) to open **History Search** and search across chat transcripts, turns, whiteboard posts, quests, and agent messages, then jump directly to the surrounding chat context.

---

## 3. Projects, Workspaces & Git Worktrees

A **Project Pod** pairs an area of the Guildhouse (its **Project Carpet** and assigned stations) with a folder on disk. Open **Project Showcase** to manage every project across **6 structured tabs**:

![Project Showcase with 6-Tab Project Settings](./images/en-project-settings.png)

- **Overview:** Project identity (name, accent color, pod glyph), live badges (branch, active worktrees, open quests, waiting approvals, carpet size), quick links to **Project Talk** and **Guild Whiteboard**, and usage metrics.
- **Workspace & Git:** Bind a repository folder (with native folder picker), toggle automatic worktrees, configure the **worktree base branch** and **branch prefix** (default `acr/`), enable auto-cleanup when removing a seat, and inspect or prune stale worktrees.
- **Permissions & Guardrails:** Review folder trust status, detected hooks/MCP servers/instructions, project-wide default approval mode, and default **autonomy mode** inherited by new companions.
- **Collaboration & Automation:** Set the project's **Collaboration Mode**, assign a **Chief of Staff** coordinator for **Project Talk** routing, and edit Markdown **Custom Instructions** shared with companions in this project.
- **Models & Harnesses:** Inspect and configure per-project harness defaults.
- **Danger Zone:** **Shelve** (and later **Restore**) inactive projects without losing history, or permanently delete a project.

### How Workspaces Are Assigned

- **Shared project folder (default):** With **Use worktrees** turned off, companions work directly in the bound project folder at the same time so you see edits immediately in your editor.
- **Separate Git Worktrees (opt-in):** Enable **Use worktrees** in **Project Showcase -> Workspace & Git** when you want parallel companions isolated from each other. The first companion keeps the main repository checkout; each additional companion receives an isolated **Git Worktree** under `<data-dir>/worktrees/<repo-hash>/` branching from the project's configured base branch and prefix (default `acr/<seat>`, up to 16 worktrees per project).
- **Projects without a repository folder:** Receive an owner-only app folder under `<data-dir>/workspaces/<project-id>` (never the OS temp folder).
- **Non-Git folders or unsplit repositories:** If a folder is not a Git repository, has no initial commit, or uses Git settings that cannot be safely split (such as external filters or custom `core.worktree`), companions share the bound folder directly.

### Managing & Removing Worktrees

Open **Project Showcase -> Workspace & Git** to inspect active worktrees, branch names, dirty status, and unmerged commits:

- Clean, idle worktrees can be removed in one click, or pruned together via **Prune clean worktrees**.
- Worktrees with uncommitted changes or unmerged commits require explicit confirmation to discard, and the daemon verifies the working tree has not changed since you reviewed it so nothing is lost unexpectedly.
- A worktree currently locked by a running turn cannot be removed until the turn finishes or is stopped.

---

## 4. Managing Companions, Personas & Teamwork

### Adding, Editing, Retiring & Restoring Agents

Open **Add agent** from the **Companion Roster** or **Project Showcase** (each project supports up to 64 active agents):

- Pick from built-in presets (**GPT**, **Claude**, **Gemini**) or save up to 64 custom presets with your preferred harness, model, thinking level, approval mode, and autonomy mode.
- Choose which project and desk/station the companion joins.
- **Edit** any companion from its **Profile** tab in the Inspector to change display name, model, reasoning effort, approval mode, or autonomy mode.
- **Send to nap / Wake up** temporarily pauses or resumes a companion without retiring it.
- **Retire** stops active work, frees the desk, and preserves full chat and ledger history. You can **Bring back** any retired companion later from **Add agent** with its identity and persona intact.

### Personas

Personas adjust how a companion speaks (name, self-reference, user title, voice guidance, and tone strength from `Off` to `Subtle` / `Normal` / `Expressive`). A persona **never** loosens security boundaries, approval prompts, or verification behavior.

### Autonomy Modes

| Mode | Behavior |
| :--- | :--- |
| **Living** | Companions move between stations, show speech bubbles and emotes, read room events, and check Guild career stats. |
| **Work-Focused** | Keeps focus on coding tasks with minimal room chatter and subtle persona tone. |
| **Silent** | Suppresses ambient room actions and speech bubbles completely. |

### Collaboration Modes, Project Talk, Whiteboard & Quests

Configure each project's **Collaboration Mode** in the Project Showcase:

- **Guild Swarm:** Companions collaborate openly through the project's **Guild Whiteboard**, peer messages (`world_message_agent`), and mentions.
- **Native Team:** Uses each harness's native subagent / teamwork mechanisms while keeping Guild visibility.
- **Hybrid Isolated:** Keeps parallel companions focused independently; only each model family's `Lead` posts to the shared Guild Whiteboard.

Additional teamwork tools:

- **Project Talk:** Send one prompt to an entire project pod. The pod's **Chief of Staff** (or active lead fallback when none is pinned) or `@mentioned` companions pick it up and coordinate on the shared thread, with workspace file links resolving to each responding companion's worktree.
- **Guild Whiteboard:** Opens as a docked or full-screen 3-column Workbench tab combining the `[Guild]` **Comms Feed** (including live read-only mirrors of Codex plans and Claude `TodoWrite` checklists), Kanban **Quest Checklist** (`To do`, `In progress`, `In review`, `Blocked`, `Done`), and **Pinned Artifacts**.
- **Project Quests (Quest Bell):** Save reusable multi-step workflows (targeting specific seats, model families, the project lead, or Project Talk) with fillable input parameters and optional "wait for previous step" sequencing.
- **Agent Chains & Rate Limits:** Control whether agents can wake each other (`agentWakes`), per-project turns-per-minute limits, and wake debounce windows in **Settings -> Agents & Teamwork**. Inspect or immediately halt active chains via **Stop** or **Stop all**.
- **Project Scope Isolation:** Enabled by default (`Agents stay within their project`), keeping other pods anonymized and blocking cross-project messaging. Toggle off in **Settings -> Agents & Teamwork** if you want agents to see and message peers across projects.

---

## 5. Workspace Trust & Approval Modes

### Fail-Closed Workspace Trust

Every new repository folder starts **Untrusted**. While untrusted:

- Project-level hooks, MCP servers, plugins, and custom permission files do not load automatically, while your own user-level MCP servers, connectors, skills, and plugins continue working normally.
- Approval mode is restricted to **Manual**.

Click **Review folder** (in Setup, Project Showcase, or **Settings -> Harnesses & Trust**) to inspect every hook, MCP server, command, permission file, plugin, skill, and instruction file found inside the repository. High-impact entries (hooks, MCP servers, commands, permissions) are highlighted before you click **Trust this folder**. If `.codex/**`, `.claude/settings.json`, `.claude/settings.local.json`, or `.mcp.json` changes later, the daemon surfaces a review notice so you can inspect the changes or revoke trust at any time.

### Approval Modes

| Mode | What Runs Automatically | What Asks You First |
| :--- | :--- | :--- |
| **Manual** | Read-only exploration and verified `acr_world` room tools | File edits, shell commands, network calls, outside-workspace access |
| **Auto Workspace** *(requires trusted folder)* | Workspace file edits (and Codex sandboxed workspace writes) | Shell commands (Claude/Antigravity), network calls, outside-workspace access, deletes/protected config edits |
| **Smart** *(where CLI & model support it)* | Actions cleared by the CLI's native safety reviewer | Anything escalated by the CLI reviewer, plus user questions |
| **Full Control** *(per-seat explicit opt-in)* | All tool calls without prompting | Interactive user questions still reach you |

- **Project Default Approval Mode:** Set a project-wide default mode in the Project Showcase to apply across active seats and new companions in that project.
- **Interactive Questions:** Multi-question cards support single-select, multi-select, freeform input, and masked secret fields (secret answers are never written to chat history or logs).

---

## 6. Guild Workbench, Rich Output, Diff Reviews & Artifacts

![Guild Workbench Split View](./images/en-inspector-split.png)

### Multi-Tab Workbench, Up to 4 Split Columns & Activity Rail

- **Docked Drawer or Full-Screen:** Click any companion (or press `Ctrl/Cmd+B`) to open the **Guild Workbench** docked beside the 3D Guildhouse, drag its left edge to resize, or click **Expand Full-Screen** on the right-hand **Activity Rail** to fill the window. Active panes, scroll positions, and open tabs are preserved across layout switches.
- **Up to 4 Resizable Columns:** Right-click any tab to **Duplicate Tab**, **Split Right**, or close other/right tabs, or drag tabs across columns to compare a companion's conversation beside its **Changes & Artifacts**, another companion, **Project Talk**, **Guild Whiteboard**, or a **File / Artifact Viewer**.
- **Single-Row Seat Header:** Quickly switch a seat tab between **Conversation**, **Profile**, **Subagents**, **Changes & Artifacts**, and **Reward** from its compact icon switcher without losing split layout. You can set which tab opens by default when clicking a character in **Settings -> Appearance & Audio**.
- **Activity Rail:** The persistent 44px rail along the right edge gives 1-click access to **Chat**, **Project Talk**, **Guild Whiteboard**, **Files & Artifacts**, **Changes**, **Activity**, **Split**, **Expand / Dock**, and **Close Workbench**.

### Chat Composer, Live Task Lists & Rich Output

- **Live Model & Mode Pickers:** Change a companion's model, reasoning effort, and approval mode right from the composer footer.
- **Slash Commands, File & Artifact Mentions:** Type `/` for CLI skills, plugins, and `Plan` mode; type `@` to fuzzy-search workspace files; type `#` (or `@` / **@ Mention in chat**) to reference pinned artifacts.
- **Attachments:** Click the attach button (opens the native system file picker on desktop), paste from clipboard, or drag and drop files (up to 25 MiB per file on desktop, 20 files / 100 MiB per prompt). Workspace files dropped in Windows desktop automatically become lightweight `@file` mentions when inside the seat's active workspace.
- **Prompt Queue & Steering:** Send additional prompts while a companion is busy to queue them, then edit, cancel, or **Steer** a queued prompt directly into the active turn.
- **Live CLI Task Lists:** When Claude Code, Codex, or ACP companions stream task or plan updates, an expandable progress bar sits above the composer showing completed, active, and remaining steps.
- **Directional Peer Exchanges & Rich Markdown:** Peer agent messages render with distinct outgoing (`Message to`) and incoming (`Message from`) direction arrows alongside syntax-highlighted code blocks, clickable workspace file links (opening inside a File Viewer tab), and hunk-numbered diffs.
- **Seamless Inline HTML Artifacts:** When a companion emits an `html-artifact` fenced block, it renders inline directly in the chat text flow inside a sandboxed iframe (with subtle hover controls to open it in a dedicated Artifact Viewer tab or pin it to the Whiteboard while preserving its seat worktree context).

### Interactive Code, Diff & Image Reviews

![Guild Workbench with Live Task List, Peer Exchanges, and Inline Diff Review](./images/en-workbench-review.png)

Open the **Changes & Artifacts** tab (or any **File / Artifact Viewer** tab) to inspect work and send precise, structured feedback:

- **Per-Turn & Uncommitted Diffs:** Inspect file-by-file additions, deletions, and hunk-numbered diffs by turn or uncommitted working tree, and rewind conversations or supported file checkpoints (Claude Code: conversation + native file checkpoints; Codex: conversation rewind).
- **One-Click Peer Diff Review:** Click **Ask for peer review** on any diff card to send that diff straight to another companion in the project for review.
- **Line, Diff-Side & Text Selection Comments:** Click or drag line gutters on source files and diffs (preserving **Old** vs. **New** diff sides and line numbers), or highlight any text selection to attach a comment via the floating review popover.
- **Image Region Annotations:** Click and drag boxes on image previews in the Artifact/File Viewer to attach region-specific comments.
- **Expandable Draft Chips & Batch Send:** Review comments queue into the target companion's composer as expandable per-file draft chips that link back to the originating worktree. If a review exceeds the per-message budget, the composer offers **Send first batch (X)** and keeps unsent comments safely in the draft.
- **Desktop File Actions:** Supported files and artifacts offer **Open with default app** (PDFs, images, videos, HTML, and common source/config files; executables and script-launching formats are excluded) and **Show in folder**.
- **Local File Links:** An absolute path in an agent reply opens in the desktop Workbench, including files in a CLI’s temporary directory. For paths with spaces, the agent can wrap the path in backticks or use a Markdown link.

### Guild Whiteboard & Pinned Artifact Previews

![Guild Whiteboard 3-Column View with Sandboxed HTML Artifact Preview](./images/en-artifact-preview.png)

Artifacts pinned to a project appear in both the **Guild Whiteboard** (3-column full-screen or compact tabbed docked view) and the **Changes & Artifacts** tab through one unified artifact card component:

- **Markdown (`.md`, `.mdx`):** Formatted document reading view.
- **Code & Plain Text:** Syntax-highlighted monospace scrollable view with reviewable line gutters.
- **Images, Video & Audio:** Native inline media players (with image region commenting in the viewer).
- **HTML Artifacts (`.html`, `.htm`, `.xhtml`, `text/html`):** Rendered inside a strictly isolated iframe (`sandbox="allow-scripts"`, `referrerPolicy="no-referrer"`, with **no** `allow-same-origin`, `allow-top-navigation`, `allow-popups`, or `allow-forms` privileges, plus a defense-in-depth Content Security Policy blocking network/frame/form access). Switch anytime between **Rendered** and **Source** view using the toolbar above the preview.
- **Direct Fullscreen & Viewer Tabs:** Every supported artifact card (all types except audio) includes **Preview**, **Full screen**, **@ Mention in chat**, and **Open in viewer tab** actions.

### Subagents & Rewards

- **Subagents Tab:** Monitor spawned child agents with tier badges (`Direct thread`, `Steer via lead`, or `Approve & cancel only`) and inspect or approve child tool requests directly.
- **Reward Tab:** Grant treats or headpats to celebrate completed milestones and track each model family's Guild career stats and Guild Coins.

---

## 7. Build Mode & Room Customization

![Build Mode Furniture Catalog](./images/en-build-mode.png)

Press **`Ctrl/Cmd+Shift+B`** or click the **Build** orb to customize your Guildhouse:

- **Catalog Categories:** Browse **Stations** (Coding Desk, Browser Bay, Drawing Corner, Research Nook, Guild Whiteboard, Quest Bell), **Lounge & Decor** (Lounge Sofa, Coffee Bar, Arcade Cabinet, Cat Tree, Trophy Case, Room Divider, Aquarium, Vinyl Deck, Snack Bar, Bulletin Kiosk, Plants, Lanterns), **Carpets** (Project Carpets drawn to any size), and **Floors** (Wood, Stone, Accent tiles).
- **Place, Move, Rotate & Flip:** Click existing furniture to pick it up and reposition it. Press **`R`** while placing or hovering furniture to rotate/flip across all 4 axial orientations (`SE`, `SW`, `NW`, `NE`).
- **Room Size:** Grow or shrink the floor in any direction (`North`, `South`, `East`, `West`, or `All sides`) up to `4,096` floor tiles. Edges with furniture on them are protected until cleared.
- **Room Presets & JSON Layouts:** Apply curated presets (**Cozy Studio Lounge**, **Focus Atelier**, **Arcade & Cafe Hall**) or **Export JSON** / **Import JSON** layouts to share room designs across machines (imports preserve all projects, seats, and stations).
- **Creative Mode & Project Storage:** Enable **Creative Mode** to unlock all coin-gated decor immediately, or park unused project stations on the **Project Storage** shelf.
- **Full Undo / Redo:** Every single edit, room expansion, preset, or layout import is reversible with **`Ctrl/Cmd+Z`** and **`Ctrl/Cmd+Y`** (`Ctrl/Cmd+Shift+Z`).

---

## 8. Appearance, Window Controls, Audio & Notifications

![Guildhouse Settings: Appearance and Window Controls](./images/en-settings-appearance.png)

Open **Settings -> Appearance & Audio** (`Ctrl/Cmd+,`) to customize the desktop experience:

- **Guild Theme & Scene:** Switch UI skin and 3D furniture packs together between **Modern Studio**, **Sunlit Fantasy**, and **Cyberpunk Loft**.
- **Lighting Mood:** Choose **Sunlit Morning**, **Honey Afternoon**, **Lantern Evening**, or **Auto** (follows time of day).
- **Window Controls & Native Fullscreen *(Desktop app)*:**
  - Drag any window edge or corner to resize freely down to the safe minimum logical bounds (`960x600`, automatically reduced on smaller laptop displays) so panels never clip or collapse. Normal window position, size, maximized state, and fullscreen state are persisted to `<data-dir>/window-state.json` with multi-monitor work-area clamping.
  - Toggle **Window -> Full screen** in **Settings -> Appearance & Audio** (or press **`F11`** on Windows/Linux, **`Ctrl+Cmd+F`** on macOS) to enter or leave OS native fullscreen mode; exiting fullscreen cleanly restores your prior normal or maximized geometry.
  - Adjust **Interface Scale** (`80%` to `150%`, or `Ctrl/Cmd+=`, `Ctrl/Cmd+-`, `Ctrl/Cmd+0`) to scale text, controls, and the room together.
- **Graphics & GPU Budget:** Choose **High** (60 FPS, up to 2x DPR, full glass blur), **Balanced** (60 FPS active / 30 FPS idle, 1.5x DPR), or **GPU Saver** (20-30 FPS, 1x DPR, no glass blur for heavy local GPU workloads). Frame pacing automatically throttles when the window is unfocused or hidden.
- **Campus & HUD:** Toggle idle wandering, speech bubbles, nameplate visibility (`Always` vs `On hover or selection`), **Default character click tab** (Conversation, Profile, Subagents, Changes & Artifacts, or Reward), hover tip delay, Enter-to-send behavior, and Reduce Motion.
- **Audio & Notifications:** Configure per-event harp/bell chimes, optional theme-matched ambient soundscapes (auto-pauses when hidden), background desktop notifications (for approvals, questions, finished/failed turns, CLI limits, long chains, and mentions), and **Keep the PC awake while agents work** (Windows AC power).

---

## 9. Automatic Updates & Version Info

![Guildhouse Settings: About and Updates](./images/en-settings-about.png)

- On desktop startup (controlled by **Check for updates on startup** in **Settings -> About**), Agent Connect! Re: Code checks the official **[GitHub Releases](https://github.com/KCFindstr/agent-connect/releases)** endpoint (`https://github.com/KCFindstr/agent-connect`) for a newer version.
- If you are offline, rate-limited, or no release is published yet, the check handles it gracefully without interrupting your work.
- When an update is available, a clickable **`Update vX.Y.Z`** pill appears in the top-right HUD toolbar (alongside an indicator dot on Settings and About) and opens **Settings -> About** directly.
- Inside **Settings -> About -> Updates**, you can inspect release notes, trigger a manual **Check for updates**, view in-place upgrade instructions (your local projects, chat history, and settings are preserved), copy build/commit info, or open the strictly validated GitHub Release download URL in your browser.

---

## 10. Remote Companion & Remote PC Access

Remote access is **disabled by default** so your Guildhouse is only reachable from your host machine unless you explicitly turn it on. You can pair two access tiers:

- **Pocket Companion (mobile):** Read/write access for phones and tablets. Hides host disk paths, persona text, and raw tool outputs, and respects the host's Remote Approval Policy.
- **Remote PC (full desktop in browser):** Full local-app parity from another computer's browser (projects, host path autocomplete, files, diffs, Git actions, artifacts, CLI sign-in, settings, and Build Mode). Remote PC grants host-level control (it can run host programs via CLI executable paths or project actions, auto-approve agents, and read any folder by creating a project there). Only Companion device/passphrase/listener administration stays local-host-only.

### Setting Up from the Desktop App

1. Connect your client and host computer to the same trusted Wi-Fi/LAN, Tailscale/WireGuard network, or HTTPS reverse proxy. Direct LAN HTTP is unencrypted.
2. In **Settings -> Remote Companion**, choose **Enable Companion**, then choose **Restart now**. The desktop detects its private IPv4 address, selects an available port, and displays the address to open. If your firewall prompts, allow access on your private network.
3. Set a passphrase, choose **Pocket Companion** or **Remote PC** under **Pair a device**, and generate a short-lived 6-digit pairing code and link/QR code.
4. Open the pairing link on your phone or remote PC browser, enter the 6-digit code and passphrase, and unlock. Paired sessions persist across browser refreshes and host daemon restarts until you sign out or revoke the device.

Use **Custom address** if you need to specify a different private IPv4 interface or use your own HTTPS proxy or Cloudflare Access tunnel. Enter the proxy's HTTPS address and forward HTTP and WebSocket traffic to `http://127.0.0.1:41732` on the host machine.

### Headless Server Mode (`acr-daemon` + `acr companion`)

You can run Agent Connect on a headless Linux, macOS, or Windows server without the Tauri desktop shell:

```bash
# 1. Start the headless daemon serving the built web UI over LAN or behind an HTTPS proxy
acr-daemon --companion-lan --web-dist /path/to/apps/web/dist
# Or behind a Tailscale / Caddy / Nginx / Cloudflare Access HTTPS proxy:
acr-daemon --companion-origin https://devbox.example.ts.net --web-dist /path/to/apps/web/dist

# 2. Set the Companion passphrase over authenticated local IPC (reads from TTY or stdin)
acr companion set-passphrase

# 3. Generate a 6-digit Remote PC pairing code and URL (use --pocket for mobile)
acr companion pair --desktop --ttl 300

# 4. Inspect status or manage enrolled devices locally
acr companion status
acr companion devices
acr companion revoke <device-id>
```

On headless servers without an OS keychain daemon (such as Linux servers without D-Bus Secret Service), `acr-daemon` automatically falls back to an owner-only (`0600`) `<data_dir>/vault.json` (or pass `--vault-file`).

### Security Protections

- **Pocket Companion** devices never receive local host filesystem paths, persona text, or raw tool outputs, and cannot raise a seat or project's approval mode.
- **Remote PC** devices require explicit `companion:desktop` pairing authorization and effectively hold host-level control (running host programs via CLI paths or project actions, auto-approving agents, and reading any folder via projects). Only Companion device, passphrase, remote approval policy, and listener administration remains local-host-only. When using direct LAN `http://`, traffic is unencrypted, so pair Remote PC only on trusted networks or behind HTTPS (Tailscale/reverse proxy/Cloudflare Access).
- Revoke any paired device immediately from **Settings -> Remote Companion -> Paired devices** or `acr companion revoke <device-id>`; active WebSocket connections and persisted sessions terminate immediately.

---

## 11. Keyboard Shortcuts

All shortcuts are also listed in **Settings -> Shortcuts**. On macOS, use `Cmd` in place of `Ctrl`.

### Everywhere

| Action | Shortcut |
| :--- | :--- |
| Search and run anything (Command Palette) | `Ctrl+K`, `Ctrl+Shift+P`, `Ctrl+P`, or `F1` |
| Search history | `Ctrl+Shift+F` or `Ctrl+F` |
| Open Settings | `Ctrl+,` |
| Show or hide Guild Workbench / Inspector | `Ctrl+B` |
| Open 1st to 9th companion | `Ctrl+1` through `Ctrl+9` |
| Show or hide Guild Activity | `Ctrl+J` |
| Show or hide Quick Prompt | ``Ctrl+` `` |
| Enter or leave Build Mode | `Ctrl+Shift+B` |
| Increase / decrease / reset interface scale | `Ctrl+=` / `Ctrl+-` / `Ctrl+0` |
| Toggle native full screen *(Desktop app)* | `F11` *(macOS: `Ctrl+Cmd+F`)* |
| Close open modal, drawer, or Zen Mode | `Esc` |

### On the Guildhouse Canvas

| Action | Shortcut |
| :--- | :--- |
| Open Quick Prompt | `/` |
| Hide or show HUD (Zen Mode) | `H` |
| Move camera view | `W`, `A`, `S`, `D` or Arrow keys |
| Zoom in / out | `+` / `-` |
| Hold to drag camera view | `Space` + drag |

### Build Mode & Chat

| Scope | Action | Shortcut |
| :--- | :--- | :--- |
| **Build Mode** | Rotate / flip furniture | `R` |
| **Build Mode** | Undo / Redo | `Ctrl+Z` / `Ctrl+Y` or `Ctrl+Shift+Z` |
| **Build Mode** | Cancel placing | `Esc` |
| **Chat Composer** | Send message | `Enter` *(or `Ctrl+Enter` when Enter-to-send is off)* |
| **Chat Composer** | Insert new line | `Shift+Enter` *(or `Enter` when Enter-to-send is off)* |
| **Chat Composer** | Pick / dismiss autocomplete | `Up` / `Down` / `Enter` / `Esc` |

---

## 12. Data, Backups & Troubleshooting

### Local Data & Retention

Open **Settings -> Data & Health** to view your data directory, SQLite database size, WAL size, row counts, and retention policies:

- **Activity retention:** Keeps the newest `20,000` entries by default (configurable).
- **Token & cost usage retention:** Kept forever by default (`0`), or configurable in days.
- **Account quota history:** Retained for `180` days.
- **Clean uninstall (Windows):** Selecting **Delete the application data** in the Windows uninstaller removes local Agent Connect data (`~/.agent-connect`), WebView2 caches, and stored Windows Credential Manager entries without affecting in-place upgrades.

### CLI Maintenance (`acr`)

The bundled `acr` CLI provides safe local inspection and maintenance:

```bash
# Check database integrity, storage sizes, and CLI availability on PATH
acr doctor
acr doctor --json

# Checkpoint and truncate the SQLite WAL (stop the desktop app first)
acr doctor --checkpoint

# Export or import room tiles and unbound decor
acr layout export --out guildhouse-layout.json
acr layout import guildhouse-layout.json
```

### Common Troubleshooting

- **CLI shows "Signed out" or "Not installed":** Install the CLI from its official source, sign in from a terminal (`claude auth login`, `codex login`, or `agy acp --login`), then click **Check again** in **Settings -> Harnesses & Trust**.
- **Codex runs read-only on Windows:** Configure Codex's Windows sandbox so workspace writes are allowed, or check the warning banner under **Settings -> Harnesses & Trust**.
- **"The `acr` program is missing next to the app":** Reinstall the desktop bundle (or run `pnpm build:sidecar` when running from source). Without `acr`, agents can still code, but room actions (`world_*`) and Guild Whiteboard MCP tools (`board_*`) are unavailable.
- **Companion says "previous process may still be running" (`OWN_WRITER_LEASE_HELD`):** Stop the seat or restart the desktop app so the daemon can confirm the previous process tree exited and release the workspace writer lease.
- **3D campus fails to render ("WebGL is unavailable"):** Update GPU drivers or enable hardware acceleration; on laptops with dual GPUs, switching **Graphics & GPU budget** to **Balanced** or **GPU Saver** reduces load.
- **Window hides instead of quitting:** Closing the main window minimizes Agent Connect! Re: Code to the system tray so running turns can finish. Use the **system tray -> Quit** menu to trigger a clean graceful shutdown.
- **Collecting debug logs (production builds):** Desktop runtime logs, Rust panics, and unhandled frontend errors are written to your OS temp directory under `agent-connect-logs/acr-desktop.log` (rotated to `acr-desktop.prev.log`, capped at 2 x 4 MiB). Set `RUST_LOG=acr_drivers=debug` before launching to increase verbosity.

## Future Enhancements

The Changes panel is planned to gain a **Branch vs Base** scope for comparing a branch with its base and a side-by-side diff toggle.
