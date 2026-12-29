# Agent Connect! Re: Code User Guide

**English** | [简体中文](./user-guide.zh-CN.md) | [Back to README](../README.md)

This guide covers every desktop workflow in **Agent Connect! Re: Code**, from first-run CLI setup, 6-tab Project Settings, and opt-in Git worktrees to the multi-tab Guild Workbench, interactive diff/image reviews, HTML artifact previews, Build Mode customization, native auto-updates, Remote Companion / Remote PC access, and troubleshooting.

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
2. **Your CLIs:** Checks which CLIs are installed, signed in, and healthy. If a CLI is signed out, copy its sign-in command from the card, sign in, and click **Check again**. Use **Locate CLI...** for a custom binary path (editable later under **Settings -> Harnesses & Trust**, with **Use auto-detect** to reset).
3. **Project:** Bind a Project Pod to a local folder (Git repository or plain directory).
4. **Agents & Personas:** Pick starting models, thinking levels (reasoning effort), and optional character personas.
5. **Safety:** Keep the repository untrusted in `Manual` mode or review its hooks/MCP servers/instructions to trust it.
6. **Test Prompt:** Sends a read-only hello prompt through the real CLI (showing **Queued**, streaming the live reply, reporting pre-send errors for retry, and summarizing the outcome or **Skipped** on finish).

---

## 2. Navigating the Guildhouse

![Agent Connect! Re: Code Guildhouse Overview](./images/en-guildhouse-overview.png)

- **Top-left (Guild Crest):** Connection status (`Daemon`, `Companion`, or `Demo`), guild coins, and active seats.
- **Top-right (Orb Cluster):** Quick access to **Guild Activity** (`Ctrl/Cmd+J`), **Project Showcase**, **Guild Whiteboard**, **Build Mode** (`Ctrl/Cmd+Shift+B`), history search, and **Settings** (`Ctrl/Cmd+,`). The **More** menu (`⋯`) holds **Treasury & Stats**, the companion roster, the minimap, Zen Mode, the Command Palette, Remote Companion, and the language.
- **Bottom-center (Party Strip & Quick Prompt):** Live portrait cards with an outer remaining-quota ring (reflecting the lower remaining percentage across 5-hour and 7-day windows) and a visual hover card showing both 5h/7d remaining quotas, model, and status. Click a companion to open them in the **Guild Workbench** (right-click a character on the campus to jump directly to a specific tab), drag a portrait onto a station to reassign them, or press `/` to open **Quick Prompt** (`@mentions`, Project Talk routing, starter templates).
- **Bottom-right (Minimap) & Camera:** Click or drag the minimap to pan smoothly, drag/right-drag or use `WASD`/Arrows to pan, scroll/pinch or `+`/`-` to zoom, or hold `Space` while dragging.
- **Zen Mode (`H`):** Hides all chrome while keeping pending approval alerts visible; press `H` or `Esc` to restore.
- **Command Palette & History Search:** Press `Ctrl/Cmd+K` (`Ctrl/Cmd+Shift+P` / `F1`) to jump to any companion, project, modal, or action; press `Ctrl/Cmd+Shift+F` (`Ctrl/Cmd+F`) to search chat transcripts, turns, whiteboard posts, quests, and peer messages.

---

## 3. Projects, Workspaces & Git Worktrees

A **Project Pod** pairs an area of the Guildhouse (its **Project Carpet** and assigned stations) with a folder on disk. Open **Project Showcase** to manage every project across **6 tabs**:

![Project Showcase with 6-Tab Project Settings](./images/en-project-settings.png)

- **Overview:** Project identity (name, accent color, glyph), live status badges, quick links to **Project Talk** and **Guild Whiteboard**, and usage metrics.
- **Workspace & Git:** Bind a repository folder, toggle **Use worktrees**, configure the **worktree base branch** and **branch prefix** (default `acr/`), enable auto-cleanup on seat removal, and inspect or prune stale worktrees.
- **Permissions & Guardrails:** Review folder trust status, detected hooks/MCP servers/instructions, project-wide default approval mode, and default **autonomy mode** inherited by new companions.
- **Collaboration & Automation:** Set the **Collaboration Mode**, assign a **Chief of Staff** coordinator for **Project Talk**, and edit Markdown **Custom Instructions** shared with companions.
- **Models & Harnesses:** Configure per-project harness defaults.
- **Danger Zone:** **Shelve** (and later **Restore**) inactive projects without losing history, or permanently delete a project.

### Workspace Assignment & Worktree Lifecycle

- **Shared project folder (default):** With **Use worktrees** off, companions work concurrently in the bound project folder so edits appear immediately in your editor.
- **Separate Git Worktrees (opt-in):** Enable **Use worktrees** in **Project Showcase -> Workspace & Git** to isolate parallel companions. The first companion keeps the main checkout; each additional companion gets an isolated worktree under `<data-dir>/worktrees/<repo-hash>/` (default `acr/<seat>`, up to 16 per project). If Git cannot create a worktree (for example, no initial commit), the additional turn fails with an explanation; turning **Use worktrees** off keeps existing worktrees intact.
- **Projects without a repository folder:** Receive an owner-only app folder under `<data-dir>/workspaces/<project-id>` (never the OS temp folder).
- **Managing & pruning:** Clean, idle worktrees can be removed in one click or pruned together. Worktrees with uncommitted changes or unmerged commits require explicit confirmation (with drift verification before deletion), and worktrees locked by a running turn cannot be removed until the turn ends.

---

## 4. Managing Companions, Personas & Teamwork

### Adding, Editing, Retiring & Restoring Agents

Open **Add agent** from the **Companion Roster** or **Project Showcase** (up to 64 active agents per project):

- Pick from built-in presets (**GPT**, **Claude**, **Gemini**) or save up to 64 custom presets with preferred harness, model, thinking level, approval mode, and autonomy mode.
- Edit display name, model, effort, approval mode, or autonomy mode from a companion's **Profile** tab; use **Send to nap / Wake up** to pause temporarily.
- **Retire** stops active work, frees the desk, and preserves full chat and ledger history; **Bring back** restores any retired companion with its identity and persona intact.

### Personas & Autonomy Modes

Personas adjust tone and phrasing (name, self-reference, user title, voice guidance, and tone strength) and **never** loosen security boundaries, approval prompts, or verification behavior.

| Mode | Behavior |
| :--- | :--- |
| **Living** | Moves between stations, shows speech bubbles and emotes, reads room events, and spends pocket money on coffee, snacks, arcade matches and gifts it chooses for teammates. |
| **Work-Focused** | Keeps focus on coding tasks with minimal room chatter and subtle persona tone. |
| **Silent** | Turns off the agent's room, Whiteboard, quest and message tools. Pinning artifacts and reading the mailbox still work. |

### Collaboration Modes, Project Talk, Whiteboard & Quests

- **Collaboration Modes:** Choose **Guild Swarm** (open collaboration via Guild Whiteboard, `world_message_agent`, and mentions), **Native Team** (harness-native subagent/teamwork mechanisms with Guild visibility), or **Hybrid Isolated** (independent parallel work; only each model family's `Lead` posts to the shared Whiteboard).
- **Project Talk:** Send one prompt to an entire pod. The **Chief of Staff** (or active lead fallback) or `@mentioned` companions coordinate on the shared thread, with file links resolving to each responding companion's worktree.
- **Guild Whiteboard:** Docked or full-screen 3-column Workbench tab combining the `[Guild]` **Comms Feed** (including live read-only mirrors of Codex plans and Claude `TodoWrite` checklists), Kanban **Quest Checklist** with multi-select status filters (`To do`, `In progress`, `In review`, `Blocked`, `Done`), bulk status/assignee edits, and visual attachment cards in quest editing, plus **Pinned Artifacts**.
- **Project Quests (Quest Bell):** Save reusable multi-step workflows with fillable input parameters and optional sequential execution.
- **Agent Chains & Scope Isolation:** Configure `agentWakes`, per-project turns-per-minute limits, wake debounce windows, and **Agents stay within their project** (enabled by default) in **Settings -> Agents & Teamwork**; halt active wake chains anytime via **Stop** or **Stop all**.

---

## 5. Workspace Trust & Approval Modes

Every new repository folder starts **Untrusted**: project-level hooks, MCP servers, plugins, and custom permission files do not load automatically (your user-level global MCP servers, connectors, skills, and plugins continue working), and approval mode is restricted to **Manual**.

Click **Review folder** (in Setup, Project Showcase, or **Settings -> Harnesses & Trust**) to inspect detected hooks, MCP servers, commands, permission files, plugins, skills, and instruction files before clicking **Trust this folder**. If `.codex/**`, `.claude/settings.json`, `.claude/settings.local.json`, or `.mcp.json` changes later, the daemon surfaces a review notice and re-isolates project settings until re-accepted.

| Mode | What Runs Automatically | What Asks You First |
| :--- | :--- | :--- |
| **Manual** | Read-only exploration and verified `acr_world` room tools | File edits, shell commands, network calls, outside-workspace access |
| **Auto Workspace** *(trusted folder)* | Workspace file edits (and Codex sandboxed workspace writes) | Shell commands (Claude/Antigravity), network calls, outside-workspace access, deletes/protected configs |
| **Smart** *(where CLI & model support it)* | Actions cleared by the CLI's native safety reviewer | Anything escalated by the reviewer, plus user questions |
| **Full Control** *(per-seat opt-in)* | All tool calls without prompting | Interactive user questions still reach you |

You can set a project-wide default approval mode in **Project Showcase**. Interactive multi-question cards support single-select, multi-select, freeform input, and masked secret fields (secret answers are never written to chat history or logs).

---

## 6. Guild Workbench, Rich Output, Diff Reviews & Artifacts

![Guild Workbench Split View](./images/en-inspector-split.png)

### Multi-Tab Workbench & Activity Rail

- **Docked or Full-Screen:** Click any companion (`Ctrl/Cmd+B`) to open the **Guild Workbench** beside the 3D Guildhouse, drag its left edge to resize, or expand full-screen via the right-hand **Activity Rail** (up to **4 resizable split columns**; right-click tabs to **Duplicate Tab**, **Split Right**, or drag across columns). Switching tabs preserves each tab's scroll position, and closing a tab returns to the most recently visited tab (MRU).
- **Single-Row Seat Header:** Switch between **Conversation**, **Profile**, **Subagents**, **Changes & Artifacts**, and **Treats** without disturbing split layout (configure the default character click tab in **Settings -> Appearance & Audio**).
- **Activity Rail:** Persistent 44px strip for 1-click access to Chat, Project Talk, Guild Whiteboard, Files & Artifacts, Changes, Activity, Split, Expand/Dock, and Close.

### Composer, Live Task Lists & Rich Output

- **Live Pickers & Mentions:** Switch model, reasoning effort, and approval mode from the composer footer; type `/` for CLI skills, plugins, and `Plan` mode, `@` for fuzzy workspace files, and `#` for pinned artifacts.
- **Attachments & Prompt Queue:** Attach via native file picker, clipboard paste, or drag-and-drop (up to 25 MiB per file, 20 files / 100 MiB per prompt on desktop; workspace files dropped on Windows become `@file` mentions). Queue additional prompts while a companion is busy, then edit, cancel, or **Steer** directly into the active turn.
- **Semantic Tool Calls, Live Task Lists & Peer Exchanges:** Per-CLI command parsing turns raw JSON tool calls into compact, human-readable pills (with a one-click **View raw JSON** toggle). An expandable progress bar above the composer mirrors live CLI plans/to-dos; peer agent messages show clear outgoing (`Message to`) and incoming (`Message from`) direction cards alongside syntax-highlighted code, clickable workspace/local file links (including CLI temp paths and image previews up to 10 MiB; wrap paths with spaces in backticks or Markdown links), and hunk-numbered diffs.

### Interactive Code, Diff & Image Reviews

![Guild Workbench with Live Task List, Peer Exchanges, and Inline Diff Review](./images/en-workbench-review.png)

Open **Changes & Artifacts** (or any **File / Artifact Viewer** tab) to inspect work and leave surgical feedback:

- **Per-Turn & Uncommitted Diffs:** Inspect additions, deletions, and hunk-numbered diffs by turn or uncommitted working tree, trigger one-click **Ask for peer review** to send a diff to another companion, and rewind conversations or supported file checkpoints (Claude Code: conversation + native file checkpoints; Codex: conversation rewind).
- **Line, Diff-Side, Selection & Image Comments:** Click or drag line gutters (preserving **Old** vs. **New** diff sides), highlight text selections, or draw boxes on image previews to attach comments. Comments group into expandable per-file draft chips linked to the originating worktree and support **Send first batch (X)** when over message budget.
- **Desktop File Actions:** Supported files and artifacts offer **Open with default app** (excluding executables and script-launching formats) and **Show in folder**.

### Guild Whiteboard & Artifact Previews

![Guild Whiteboard 3-Column View with Sandboxed HTML Artifact Preview](./images/en-artifact-preview.png)

Both inline `html-artifact` chat embeds and artifacts pinned to the **Guild Whiteboard** / **Changes & Artifacts** share the same preview pipeline:

- **Supported Formats:** Markdown (`.md`, `.mdx`), syntax-highlighted code/plain text with reviewable gutters, native image/video/audio media players, and isolated HTML previews (`.html`, `.htm`, `.xhtml`, `text/html`).
- **Isolated HTML Rendering:**
  - On desktop, HTML artifacts and inline `html-artifact` chat embeds are served through the dedicated read-only **`acr-artifact://`** custom protocol with authoritative HTTP CSP (`connect-src 'none'`, `form-action 'none'`, `frame-src 'none'`, `object-src 'none'`), containment-verified relative workspace subresources, and a **Rendered / Source** toggle. External `https:` assets are blocked by default and only enabled when the project is trusted or you explicitly opt in via the preview controls (`allow_artifact_external_assets`).
  - In browser / Remote Companion contexts, HTML renders inside a strict sandboxed `srcDoc` iframe (`sandbox="allow-scripts"`, `referrerPolicy="no-referrer"`, defense-in-depth `<meta>` CSP, no `allow-same-origin` / `allow-top-navigation` / `allow-popups` / `allow-forms`).
- **Quick Actions:** Inline chat embeds offer hover controls to open in an **Artifact Viewer** tab or pin to the Whiteboard; artifact cards offer **Preview**, **Full screen**, **@ Mention in chat**, and **Open in viewer tab**.

### Subagents & Treats

- **Subagents Tab:** Monitor spawned child agents with tier badges (`Direct thread`, `Steer via lead`, or `Approve & cancel only`), view the lead's initial prompt and live background progress in each child's chat thread, and approve child tool requests directly. Reusable subagents stay visible in idle/sleeping standby (`Zzz`) with smooth entrance/exit animations until explicitly dismissed or reset.
- **Treats Tab:** Send a Headpat (free), Honey Scone (300), Mana Parfait (1,200) or MVP Trophy (3,600) with an optional note; the coins go to the agent's purse, and a short Undo follows. The **Careers** page (trophy case or Stats) counts treats, coins minted and arcade bests per agent.
- **Guild Coins:** Every second of agent work (and of each running subagent) mints 1 coin into the **Coin Mint**. A gold bubble appears from 300 coins; click it or the Mint to collect. Agents also get 200 coins of pocket money for their first finished turn every 5 hours.

---

## 7. Build Mode & Room Customization

![Build Mode Furniture Catalog](./images/en-build-mode.png)

Press **`Ctrl/Cmd+Shift+B`** or click the **Build** orb to customize your Guildhouse:

- **Catalog:** Browse **Stations** (Coding Desks, Browser Bays, Drawing Corners, Research Nooks, Guild Whiteboards, Quest Bells), **Lounge & Decor** (sofas, coffee/snack bars, arcade cabinets, dividers, plants, lanterns, and more), **Project Carpets**, and **Floor Tiles** (Wood, Stone, Accent).
- **Place, Move & Rotate:** Click or tap placed furniture to open its actions above it: rotate 90°, rotate 180°, move or remove. Press **`R`** to rotate it too, across all 4 axial orientations (`SE`, `SW`, `NW`, `NE`). Drag furniture or a carpet to move it, and drag a carpet's edge to resize it.
- **Room Size, Presets & JSON Layouts:** Expand or shrink the floor up to `4,096` tiles (occupied edges are protected), apply built-in **Room Presets**, or **Export / Import JSON** layouts (preserving all projects, seats, and stations).
- **Prices & Spares:** Desks, whiteboards, quest bells, carpets, plants, floors, walls and room size are free; other pieces cost coins per copy. A removed piece stays yours as a spare and is free to place again, undoing a purchase refunds it, and presets use your spares first, then show one total. The Coin Mint can be moved but not removed.
- **Creative Mode & Undo/Redo:** Enable **Creative Mode** to place every piece for free (marked "Creative"), park unused stations in **Project Storage**, and reverse any edit with `Ctrl/Cmd+Z` / `Ctrl/Cmd+Y` (`Ctrl/Cmd+Shift+Z`).

---

## 8. Appearance, Window Controls, Audio & Notifications

![Guildhouse Settings: Appearance and Window Controls](./images/en-settings-appearance.png)

Open **Settings -> Appearance & Audio** (`Ctrl/Cmd+,`):

- **Theme & Lighting:** Switch UI skin and 3D scene packs together (**Modern Studio**, **Sunlit Fantasy**, **Cyberpunk Loft**) and set **Lighting Mood** (Sunlit Morning, Honey Afternoon, Lantern Evening, or Auto).
- **Window Controls & Native Fullscreen *(Desktop)*:** Resize freely down to safe minimum logical bounds (`960x600`, dynamically reduced on smaller screens, persisted to `<data-dir>/window-state.json` with multi-monitor clamping), toggle **Window -> Full screen** (`F11` on Windows/Linux, `Ctrl+Cmd+F` on macOS), and adjust **Interface Scale** (`80%` to `150%`, or `Ctrl/Cmd+=`, `-`, `0`).
- **Graphics & GPU Budget:** Choose **High** (60 FPS, up to 2x DPR, full blur), **Balanced** (60 FPS active / 30 FPS idle, 1.5x DPR), or **GPU Saver** (20-30 FPS, 1x DPR, no blur). Frame pacing throttles automatically when unfocused or hidden.
- **Campus, Audio & Alerts:** Configure idle wandering, speech bubbles, nameplate visibility, default character click tab, Enter-to-send, Reduce Motion, per-event chimes, theme ambient soundscapes, background desktop notifications, and Windows AC Keep-Awake while turns run.

---

## 9. Automatic Updates & Version Info

![Guildhouse Settings: About and Updates](./images/en-settings-about.png)

Agent Connect! Re: Code uses Tauri's native in-app updater backed by signed `latest.json` manifests on **[GitHub Releases](https://github.com/KCFindstr/agent-connect/releases)**:

- **Background Checks & Auto-Download:** Configure **Check for updates on startup**, the background **check interval**, and **Auto-download updates** in **Settings -> About -> Updates**. Offline or rate-limited checks degrade quietly without interrupting work.
- **Verified Download & Progress:** When a newer release is found, a clickable **`Update vX.Y.Z`** pill appears in the HUD toolbar. Downloads stream live progress into **Settings -> About** and are verified against the embedded `minisign` public key (including signed version verification) before staging.
- **One-Click Install & Restart:** Click **Install & restart** once downloaded. The desktop shell warns if agents are currently busy, gracefully shuts down the Rust daemon and SQLite WAL so projects, chat history, and settings stay intact, and restarts into the new version. You can also open the validated GitHub Release page (with `SHA256SUMS.txt`) for manual installs.

---

## 10. Remote Companion & Remote PC Access

Remote access is **disabled by default**. When enabled, you can pair two access tiers:

- **Pocket Companion (mobile):** Read/write access for phones and tablets. Omits host disk paths, persona text, and raw tool outputs, and enforces the host's Remote Approval Policy (no remote approval-mode escalations).
- **Remote PC (full desktop in browser):** Full local-app parity (`companion:desktop`) from another computer's browser (projects, host path autocomplete, files, diffs, Git actions, artifacts, CLI sign-in, settings, Build Mode). Remote PC effectively grants host-level control; only Companion device, passphrase, remote approval policy, and listener administration remain local-host-only.

### Setting Up from the Desktop App

1. Connect client and host on the same trusted Wi-Fi/LAN, Tailscale/WireGuard network, or HTTPS reverse proxy (direct LAN HTTP is unencrypted).
2. In **Settings -> Remote Companion**, choose **Enable Companion**, then **Restart now**. The app detects your private IPv4 address, selects an available port starting at `41732`, and shows the URL.
3. Set a passphrase (**minimum 8 characters with both letters and numbers**, Argon2id-hashed), then choose **Pocket Companion** or **Remote PC (Full Dev)** under **Connect a device** to display a permanent, high-contrast QR code and static access link (`/?mode=pocket` for Pocket Companion or the base origin for Remote PC; no 6-digit code or expiring countdown required).
4. Scan the QR code or open the address on your client browser, enter your passphrase, and choose whether to check **Keep me signed in** (when unchecked, refreshing the page requires signing in again). Signed-in sessions persist until you click **Sign out** (in **Settings -> Remote Companion** or the Pocket Companion top bar) or revoke the device on the host. Remote PC read-only viewing of local host files outside a project workspace is protected by a canonical sensitive-path blocklist.

Use **Custom address** to pick another private IPv4 interface or front the server with your own HTTPS proxy or Cloudflare Access tunnel (forwarding HTTP and WebSocket traffic to `http://127.0.0.1:41732`).

### Headless Server Mode (`acr-daemon` + `acr companion`)

Run Agent Connect on a headless Linux, macOS, or Windows server without the desktop shell:

```bash
# 1. Start the headless daemon over LAN or behind an HTTPS reverse proxy
acr-daemon --companion-lan --web-dist /path/to/apps/web/dist
# Or behind a Tailscale / Caddy / Nginx / Cloudflare Access HTTPS proxy:
acr-daemon --companion-origin https://devbox.example.ts.net --web-dist /path/to/apps/web/dist

# 2. Set the Companion passphrase (minimum 8 chars, letters and numbers) over authenticated local IPC
acr companion set-passphrase

# 3. Optionally generate a scoped pairing link (use --pocket for mobile), or open the listener URL directly and sign in with your passphrase
acr companion pair --desktop --ttl 300

# 4. Inspect status or manage enrolled devices locally
acr companion status
acr companion devices
acr companion revoke <device-id>
```

On headless servers without an OS keychain daemon (such as Linux servers without D-Bus Secret Service), `acr-daemon` falls back to an owner-only (`0600`) `<data_dir>/vault.json` (or pass `--vault-file`). Revoking any device in **Settings -> Remote Companion -> Paired devices** or via `acr companion revoke <device-id>` immediately terminates its WebSocket and persisted session.

---

## 11. Keyboard Shortcuts

Press **`Ctrl/Cmd+K`** anytime to open the **Command Palette**, or view the complete shortcut list inside **Settings -> Shortcuts**. Key highlights: `Ctrl/Cmd+B` (toggle Guild Workbench), `Ctrl/Cmd+1..9` (switch companions), `Ctrl/Cmd+Shift+B` (Build Mode), `Ctrl/Cmd+Shift+F` (History Search), `H` (Zen Mode), `F11` / `Ctrl+Cmd+F` (desktop fullscreen), and `R` / `Ctrl+Z` / `Ctrl+Y` in Build Mode.

---

## 12. Data, Backups & Troubleshooting

### Local Data, Retention & CLI Maintenance

Open **Settings -> Data & Health** to inspect your data directory, SQLite/WAL sizes, row counts, and retention defaults (20,000 activity rows, unlimited token and cost history, 180 days of quota history).

On Windows, **Delete the application data** removes the default database, backups, settings, attachments, caches and default Companion credentials. It preserves `~/.agent-connect/workspaces`, `~/.agent-connect/worktrees` and custom data directories. In-place upgrades skip cleanup. If upgrading from `0.1.0-rc.1`, install over the existing copy. **Do not select data removal in the old uninstaller**, which can delete project files.

```bash
acr doctor                              # Check DB integrity, storage sizes, and CLIs on PATH
acr doctor --json
acr doctor --checkpoint                 # Checkpoint & truncate SQLite WAL (stop desktop app first)
acr layout export --out layout.json     # Export room tiles & unbound decor
acr layout import layout.json           # Import room tiles & unbound decor (single Undo entry)
```

### Going Back to an Older Version

Version `0.1.1-rc.1` and later can usually open data that a newer version has used, so you can install the older version from [GitHub Releases](https://github.com/KCFindstr/agent-connect/releases) and keep working. If an update changed the data too much, the older version shows **"Your data was upgraded by a newer version of Agent Connect"** and changes nothing. Install the newer version again, or restore a backup.

The app saves a full copy of its database next to the original before every update step that changes its structure. Restoring one loses everything done since that copy was made:

1. Quit the app with **System tray -> Quit**. Closing the window is not enough.
2. Open the data folder named in the message (`~/.agent-connect` by default).
3. Move `guild.sqlite`, `guild.sqlite-wal`, and `guild.sqlite-shm` (if present) to another folder. Keep them until everything works again.
4. Copy the newest `guild.sqlite.bak-v...` file and rename the copy to `guild.sqlite`. The date and time (UTC) are in the file name.
5. Start the older version. If it shows the same message, repeat steps 1 to 4 with the next older backup.

Backups are never deleted automatically. Once you no longer need them, you can delete the `guild.sqlite.bak-v...` files to free up space.

### Common Troubleshooting

- **CLI shows "Signed out" or "Not installed":** Install the official CLI, sign in from a terminal (`claude auth login`, `codex login`, `agy acp --login`), then click **Check again** in **Settings -> Harnesses & Trust**.
- **Codex runs read-only on Windows:** Configure Codex's Windows sandbox so workspace writes are allowed, or check the notice under **Settings -> Harnesses & Trust**.
- **"`acr` program is missing next to the app":** Reinstall the desktop bundle (or run `pnpm build:sidecar` from source). Agents can still code, but `world_*` and `board_*` MCP tools require `acr`.
- **"`OWN_WRITER_LEASE_HELD`":** Stop the seat or restart the desktop app so the daemon can confirm the prior process tree exited and release the writer lease.
- **3D campus fails to render ("WebGL is unavailable"):** Update GPU drivers or enable hardware acceleration; switch **Graphics & GPU budget** to **Balanced** or **GPU Saver** on dual-GPU laptops.
- **Window hides instead of quitting:** Closing the main window minimizes to the system tray so active turns finish cleanly. Use **System tray -> Quit** for a graceful shutdown.
- **Debug logs (production builds):** Written to `<OS temp dir>/agent-connect-logs/acr-desktop.log` (rotated to `acr-desktop.prev.log`, capped at 2 x 4 MiB). Set `RUST_LOG=acr_drivers=debug` before launch for verbose driver logs.
