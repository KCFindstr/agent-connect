# Changelog

All notable changes to **Agent Connect! Re: Code** are documented in this file.

The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [0.2.0] - 2026-12-24

Two new companions join the Guildhouse, and agents now earn coins, take breaks and keep their own schedules. This entry covers everything since 0.1.1. Versions 0.1.2 and 0.1.3 were never released.

**Before you upgrade:** the first start converts the local database, after saving a backup next to it. Version 0.1.1 cannot open the converted database. Old rewards, model careers and the previous coin balance are not carried over.

### Added

- **New Companion: Grok:** A little-demon companion with her own portrait, character rig and three personas (Rebel Imp, Front-Row Heckler and Bratty Imp). She runs on the official `grok` CLI over ACP, with sign-in, live subagents, plan mode, questions and session resume. Grok runs tools without asking until you enable approvals in its own config, and the app shows how. `/btw` is not available for Grok yet.
- **New Companion: DeepSeek (大肥鱼):** A whale maid with a swaying tail, her own portrait, character rig and three personas (Deep-Diver, Cozy Rice Whale and Reasoning Maid). She is an appearance that any agent can wear. There is no DeepSeek CLI driver, so the agent keeps its own CLI and model.
- **Character Appearance Picker:** Click the portrait on the Profile tab to give an agent any of the five looks. An agent on a built-in default persona switches to the new character's default, and custom personas can now be used with every character.
- **Guild Coin Economy:** Agents mint 1 coin per second of work, plus 1 for each running subagent, into the new Coin Mint. Click the Mint to collect, then spend the coins on 17 priced furniture pieces. Removed pieces stay yours as free spares, and undoing a purchase refunds it. Every guild starts with 3,600 coins, and furniture you already placed stays free. Coins are cosmetic only.
- **Treats and Careers:** Send a Headpat (free), Honey Scone (300), Mana Parfait (1,200) or MVP Trophy (3,600) with an optional note and a 60-second Undo. The coins go to the agent's purse. The Careers page counts treats, minted coins and arcade bests per agent.
- **Breaks and Arcade:** Living agents spend pocket money on coffee, snacks for teammates and 45-second arcade matches while a Guildhouse window is open. Each theme has its own game (Harp Solo, Star Rescue or Neon Drift), with up to two spectators, a larger view and a top-five board. Breaks use no model calls and stop when work arrives.
- **Agent Mailbox and Notices:** Treats, headpats, gifts from teammates and arcade records land in the agent's mailbox and in a new Notices filter on the Whiteboard. They never wake an agent, which reads them with the new `world_read_mailbox` tool.
- **`/btw` Side Questions:** Ask Claude Code, Codex or Antigravity / ACP agents a quick read-only question while they work. The answer opens in its own tab, stays out of the chat history and leaves the running turn alone.
- **Diff and Code Viewer:** Diffs open in a workbench tab with unified and split layouts, syntax and word highlighting, expandable unchanged lines, a full-file view, find, change navigation and an option to ignore whitespace. The code viewer gains find, wrap and copy.
- **Git History and Actions:** The uncommitted changes view lists recent commits with branch, remote and tag badges, the number of commits left to push or pull, and per-commit diffs. A new menu gathers stage all, unstage all, discard all unstaged changes and push.
- **Files in Replies:** Agents can show images, video and audio directly in a reply, and any other file as a compact card. Files outside the workspace and remote media load only when you click them.
- **Walls and Working Furniture:** Restyle the back walls section by section with four wall styles per theme. The new Server Rack and Remote Portal open harness and remote settings, and the trophy case, bulletin kiosk, vinyl deck, lantern and coffee bar now do something when clicked too.
- **Clickable Notifications:** Clicking a desktop or browser notification jumps to the agent, approval or chat behind it. Remote browsers need HTTPS or localhost for notifications.
- **Third-Party APIs:** Codex and Claude Code agents work with a third-party API provider already set up in your environment or Codex config. Provider keys are kept out of the agents' tool shells.
- **Peer Read Access:** Agents can find and read a teammate's workspace and conversation transcript, within the project scope setting. Claude Code and ACP agents do this without an approval prompt, except for credential files.
- **Session Approvals and MCP Forms:** Claude Code tools and Codex MCP tools can now be approved for the rest of the session when the CLI offers it. Forms from MCP servers now appear as question cards with defaults, optional fields and input checks.

### Changed

- **Auto-Wake Is Now Per Agent:** Each agent has one schedule on its Profile tab, with presets, a custom interval of up to 365 days or a 5-field cron expression, and a preview of the next wake. Existing guild and project schedules are converted to per-agent ones.
- **Rewards Became Treats:** The Treats tab replaces the Reward tab, and careers are counted per agent instead of per model family. Creative Mode now places everything for free instead of unlocking coin-gated pieces. The `world_get_my_stats` and `world_get_leaderboard` tools are gone.
- **One Preview for Everything:** Linked files, pinned artifacts and attachments share one viewer with Preview and Source tabs and the same menu. Right-click a file, folder, artifact or link for actions such as opening, copying or mentioning it.
- Quota bars show how much is left instead of how much is used. They turn amber at 30% left and red at 10%.
- Chat, the Whiteboard, exports and agents use the nickname from Settings instead of the default Guild Master title.
- New guilds start with a simpler room that includes the Coin Mint, and layout imports apply all at once or not at all.
- Task lists show failed Antigravity steps, and unfinished lists on the Whiteboard stop spinning once their turn ends.
- Agent CLIs inherit your whole environment instead of a short fixed list, except for variables that can inject code. Codex agents in Auto and Smart mode follow your own Codex network setting.
- ACP agents now run on the official Agent Client Protocol SDK.

### Fixed

- Open previews stay loaded through a brief reconnect, and artifact tabs open quickly over a slow or unsteady remote connection.
- Browsers and other apps opened by an agent on Windows no longer start hidden or minimized.
- "Open in File Explorer" works for Windows paths that contain commas.
- Codex usage no longer counts cached input twice. Renamed files show as a move, and `/review` findings appear as the reply.
- Claude Code no longer hangs on MCP forms, reads answers to its questions correctly, and shows a failed compaction instead of spinning forever.
- ACP tool cards keep the right title and status, and reaching the turn request limit no longer counts as a failure.
- Slash commands such as `/compact` look the same after a restart.
- `@` and `#` suggestions work right after Chinese, Japanese, Thai and other text written without spaces.
- "Load older messages" keeps going until it reaches a message.

## [0.1.1] - 2026-12-15

First public alpha release, following the `0.1.0-rc.1` and `0.1.1-rc.1` release candidates.

### Fixed

- Windows uninstall preserves project folders and Git worktrees. Opting into data removal clears only the default profile's Companion credentials.
- Debian prereleases now sort before their final release. The `0.1.1~rc.1` package also sorts after the previously distributed `0.1.0-rc.1` package.
- Loading older chat messages continues across long runs of tool calls and thinking entries.
- New agents no longer show a false error when their starting persona was already saved.
- Corrected character design credits and bundled the license and attribution files.
- Updated the JSON parser to `serde_json` 1.0.157 and bundled SQLite to 3.54.1.

### Added

- **3D Guildhouse Campus & Build Mode:** Isometric Three.js Guildhouse renderer with three complete art packs (`pack-fantasy`, `pack-modern`, `pack-cyberpunk`), dynamic lighting moods, layered character rigs, animated subagent helpers (including reusable idle/sleeping state), interactive Build Mode with 4-direction rotation, presets, undo/redo, and `schemaVersion: 1` JSON layout import/export.
- **Multi-CLI Orchestration Drivers:** Native Rust drivers for **Claude Code**, **OpenAI Codex CLI**, and **Antigravity (`agy`) / ACP** with mid-turn steering, live plan/task checklists, native conversation/checkpoint rewind, semantic tool-command capsules, and 5-hour / 7-day quota indicators.
- **Guild Workbench & Whiteboard:** Multi-column docked/fullscreen workbench (up to 4 split panes, MRU tab history, per-tab scroll preservation), 3-column Guild Whiteboard (Comms Feed, multi-select Quest Board, sandboxed Pinned Artifacts with `acr-artifact://` isolation), line/region diff reviews, peer `ask`/`handoff` collaboration over `acr_world` MCP, and scheduled auto-wakes.
- **Persona Studio & Persistence:** Customizable companion personas persisted in SQLite (`custom_personas`), SQLite WAL storage with `PRAGMA user_version` schema management, automated `reconcile_v1_dev_schema` self-check, and a compatibility number that lets older versions open data from compatible newer ones.
- **Optional Remote Companion & Remote PC:** Built-in LAN/reverse-proxy Companion server (disabled by default) featuring single-use QR/link pairing codes for restricted Pocket Companion sessions, Argon2id strong-passphrase sign-in for full Remote PC access, WebSocket heartbeat keepalive with flicker-free reconnect, and canonical sensitive-path blocklist enforcement.
- **Cross-Platform Desktop & Auto-Updater:** Tauri v2 desktop app (`com.rabimimi.acr`) for Windows and Linux with embedded `acr` sidecar, owner-only credential file permissions, OS process-tree isolation, and minisign-verified in-app updates.
