# Changelog

All notable changes to **Agent Connect! Re: Code** are documented in this file.

The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [0.2.0] - 2026-12-30

Two new companions join the Guildhouse, and agents now earn coins, take breaks and keep their own schedules. This entry covers everything since 0.1.1. Versions 0.1.2 and 0.1.3 were never released.

**Before you upgrade:** the first start converts the local database, after saving a backup next to it. Version 0.1.1 cannot open the converted database. Old rewards, model careers and the previous coin balance are not carried over.

### Added

- Codex, Claude Code, Antigravity and Grok now keep a healthy CLI open between turns. Close it from the agent details or turn on Memory Saver to close idle connections after a delay. Closing the CLI may also stop background processes it started.

- **New Companion: Grok:** A little-demon companion with her own portrait, character rig and three personas (Rebel Imp, Front-Row Heckler and Bratty Imp). She runs on the official `grok` CLI over ACP, with sign-in, live subagents, plan mode, questions and session resume. Grok runs tools without asking until you enable approvals in its own config, and the app shows how.
- **New Companion: DeepSeek (大肥鱼):** A whale maid with a swaying tail, her own portrait, character rig and three personas (Rice-Loving Big Fish, Oh-Jingjing and Relay Worker). She is an appearance that any agent can wear. There is no DeepSeek CLI driver, so the agent keeps its own CLI and model.
- **Character Appearance Picker:** Click the portrait on the Profile tab to give an agent any of the five looks. An agent on a built-in default persona switches to the new character's default, and custom personas can now be used with every character.
- **Guild Coin Economy:** Agents mint 1 coin per second of work, plus 1 for each running subagent, into the new Coin Mint. Click the Mint to collect, then spend the coins on 17 priced furniture pieces. Removed pieces stay yours as free spares, and undoing a purchase refunds it. Every guild starts with 3,600 coins, and furniture you already placed stays free. Coins are cosmetic only.
- **Treats and Careers:** Send a Headpat (free), Honey Scone (300), Mana Parfait (1,200) or MVP Trophy (3,600) with an optional note and a 60-second Undo. The coins go to the agent's purse. The Careers page counts treats, minted coins and arcade bests per agent.
- **Breaks and Arcade:** Living agents spend pocket money on coffee, snacks and 45-second arcade matches while a Guildhouse window is open. Each theme has its own game (Harp Solo, Star Rescue or Neon Drift), with up to two spectators, a larger view and a top-five board. Breaks use no model calls and stop when work arrives.
- **Gifts Between Agents:** Living agents decide for themselves when to give a teammate a gift, with the new `world_give_gift` tool: a Headpat (free), Coffee (50), Snack (60), Honey Scone (300), Mana Parfait (1,200) or MVP Trophy (3,600), with an optional note. They pay from their own purse, and the coins of a treat go to the teammate.
- **Agent Mailbox and Notices:** Treats, headpats, gifts from teammates and arcade records land in the agent's mailbox and in a new Notices filter on the Whiteboard. They never wake an agent, which reads them with the new `world_read_mailbox` tool. Messages that wait for a busy agent and quests newly assigned to it count as unread there too, so it can read them before its turn ends.
- **`/btw` Side Chats:** Ask Claude Code, Codex, Grok or Antigravity a read-only question while they work, with files if you like, and go on with follow-up questions. The side chat stays out of the chat history and leaves the running turn alone. An agent can have several: they are listed above its message box and stay, also after a restart, until you close them. Type `@` in the main chat, or use the button in the side chat, to send what was said there along with your next message. The sent message shows which side chats went with it.
- **Diff and Code Viewer:** Diffs open in a workbench tab with unified and split layouts, syntax and word highlighting, expandable unchanged lines, a full-file view, find, change navigation and an option to ignore whitespace. The code viewer gains find, wrap and copy.
- **Git History and Actions:** The uncommitted changes view lists recent commits with branch, remote and tag badges, the number of commits left to push or pull, and per-commit diffs. A new menu gathers stage all, unstage all, discard all unstaged changes and push.
- **Files in Replies:** Agents can show images, video and audio directly in a reply, and any other file as a compact card. Files outside the workspace and remote media load only when you click them. On a phone, cards and file links open in a full-screen viewer. The cards for files an agent read or changed have a preview button too, so an HTML page it edited opens as a page.
- **Walls and Working Furniture:** Restyle the back walls section by section with four wall styles per theme. The new Server Rack and Remote Portal open harness and remote settings, and the trophy case, bulletin kiosk, vinyl deck, lantern and coffee bar now do something when clicked too.
- **Clickable Notifications:** Clicking a desktop or browser notification jumps to the agent, approval or chat behind it. Remote browsers need HTTPS or localhost for notifications.
- **Third-Party APIs:** Codex and Claude Code agents work with a third-party API provider already set up in your environment or Codex config. Provider keys are kept out of the agents' tool shells.
- **Peer Read Access:** Agents can find and read a teammate's workspace and conversation transcript, within the project scope setting. Claude Code and ACP agents do this without an approval prompt, except for credential files.
- **Session Approvals and MCP Forms:** Claude Code tools and Codex MCP tools can now be approved for the rest of the session when the CLI offers it. Forms from MCP servers now appear as question cards with defaults, optional fields and input checks.
- **Long-Press Menus:** On touch screens, press and hold a workbench tab, a character, a file card, a link or a changed file to open its right-click menu. Holding these, or a portrait to see its details, no longer brings up the browser's own image menu, link preview or text selection.
- **Continue After a Usage Limit:** When a Claude Code or Codex agent stops at a usage limit, it continues the same conversation by itself once the limit resets, also after an app restart. The error card shows when, with a switch to turn this off and on again. A new prompt from you takes over instead.
- **Next Prompt Suggestions:** When an agent finishes, the empty message box can suggest your next prompt in gray. Press Tab or the Right arrow to fill it in, or swipe right on a touch screen. Nothing is sent until you press Send. Settings has a switch for each CLI, and Antigravity's starts off because each suggestion uses about 16k input tokens.
- **New Settings:** Settings are sorted into pages for each CLI, the agents, the interface and the system, with a search. Many more things can be set, such as each CLI's program, arguments, environment variables and timeouts, Git worktrees, how long records stay, and what closing the window does. The values of environment variables are kept in the secret store and never shown again.
- **Artifact Versions:** Agents can save a new version of their own artifact under the same link, and the viewer switches between versions. Artifacts can be unpinned from the Whiteboard without losing them, and `#` in the message box finds them all.
- **Lists While You Type:** In the message box and the other long text fields, a new line in a list starts the next item: `1.` is followed by `2.`, and bullets, checkboxes and quotes go on too. Press Tab or Shift+Tab to change the level. An empty item ends the list, and Ctrl+Z takes any of it back.
- **Large Files and Downloads:** Download is in the `⋯` and right-click menu of every file, artifact and attachment you can open, also on remote devices. The largest file to preview (8 MB by default, up to 128 MB) and to download (128 MB by default, up to 4 GB) are set in Settings, under Data. A file too large to preview says so and offers the download.
- **Codex Limit Resets:** Shows how many banked usage-limit resets a Codex account has left and when each expires. You can use one after a confirmation.
- **Developer Log:** Developer mode adds a Log tab with the entries of the backend, its requests and the open pages, with filters, search and export. Right-click or hold an entry to see what happened around it, or to show only the entries of the same agent, operation or request, or hide the ones like it. Message texts and secrets are not recorded. A remote device sees it only with full desktop access.

### Changed

- **Auto-Wake Is Now Per Agent:** Each agent has one schedule on its Profile tab, with presets, a custom interval of up to 365 days or a 5-field cron expression, and a preview of the next wake. Existing guild and project schedules are converted to per-agent ones.
- **Rewards Became Treats:** The Treats tab replaces the Reward tab, and careers are counted per agent instead of per model family. Creative Mode now places everything for free instead of unlocking coin-gated pieces. The `world_get_my_stats` and `world_get_leaderboard` tools are gone.
- **One Preview for Everything:** Linked files, pinned artifacts and attachments share one viewer with Preview and Source tabs and the same menu. Right-click a file, folder, artifact or link for actions such as opening, copying or mentioning it.
- **Simpler Top Bar:** The top-right bar has 7 buttons instead of 13. Stats, the roster, the minimap, Zen Mode, the Command Palette, Remote Companion and the language moved into a **More** menu.
- Large files and diffs open quickly: the viewers draw only the lines near the view, and syntax colors are worked out in the background.
- On tablets and phones, characters moving on their own no longer raise the campus frame rate, which keeps the device cooler, and the campus slows down while you type.
- The guild badge in the top-left corner is smaller. A colored dot shows the connection state, and hovering it names the mode.
- The phone chat keeps the agent's portrait, name and state in view. Tap that row to switch conversations.
- The Squad tab on the phone gives each agent one line, which opens to its model, usage limits and controls. Projects fold, and you choose how the list is grouped (by project, by status or not at all) and sorted (last updated, your last message or order created).
- The phone companion shows what is left of each agent's usage limits on the Squad tab and above the chat, and its message box can switch the model, thinking level and approval mode and stop a turn, as on the desktop. An agent's profile, subagents, changes and treats, and the history search, now open on the phone too.
- Filter bars, such as the ones on the Whiteboard, in Activity and in Search, stay on one row that scrolls sideways.
- Agents see which Whiteboard posts and messages you wrote yourself, instead of treating them all as text from other agents.
- Queued prompts with attachments can now steer a running Claude Code turn, instead of waiting for the next turn.
- Claude Code reads the files you attach without asking for approval.
- Grok's usage limit and the time it resets now show next to the other agents' limits.
- An agent that messages a teammate learns at once when the message has to wait and why, such as a usage limit and the time it resets.
- The badge on an agent's portrait and nameplate shows the logo of its CLI (Codex, Claude, Antigravity or Grok) instead of a letter.
- Message cards between agents show whether each recipient's message is queued, delivered or failed, as your own messages do.
- The chat of a Codex subagent shows how full its context window is. In Stats, the context page also lists earlier conversations with their last recorded value.
- Quota bars show how much is left instead of how much is used. They turn amber at 30% left and red at 10%.
- Chat, the Whiteboard, exports and agents use the nickname from Settings instead of the default Guild Master title.
- New guilds start with a simpler room that includes the Coin Mint, and layout imports apply all at once or not at all.
- Task lists show failed Antigravity steps, and unfinished lists on the Whiteboard stop spinning once their turn ends.
- Agent CLIs inherit your whole environment instead of a short fixed list, except for variables that can inject code. Codex agents in Auto and Smart mode follow your own Codex network setting.
- ACP agents now run on the official Agent Client Protocol SDK.
- In Build Mode, a click or tap on furniture opens its buttons above it (rotate 90°, rotate 180°, move, remove), and they stay in place while you use them. Drag a carpet to move it or drag its edge to resize it, also on a touch screen.
- Messages you sent show their command, agents, files and web addresses marked as in the message box, and list the artifacts, side chats and comments that went along. Numbered lists keep the numbers you typed. Commands, files and comments of messages sent before this version stay unmarked.
- When you edit a queued message, your send key saves it, and the field grows with the text.
- Pressing Ctrl+S in the message box puts the whole draft aside, with its files and comments. Press it again to swap it with what you typed since.
- The copy button of an agent's message sits beside its bubble instead of on top of it. On a touch screen, tap a message to show its buttons.

### Fixed

- Approving a tool that a Claude Code or Grok subagent asked for after the main turn ended no longer fails. With Claude Code it also closed the conversation.
- Antigravity and other ACP agents in Full Control mode no longer ask for approval of an Agent Connect tool when they pass it an unknown argument.
- An approval closes in the app when its Antigravity or Grok tool call has already failed or its subagent has stopped.
- Stopping Claude Code shows the turn as interrupted. Before, it showed as failed, with an internal `[ede_diagnostic]` message.
- One-time Claude Code timers leave the background task bar after they run. Before, they stayed there as waiting and kept the agent's CLI process open.
- Stop now also works while a prompt is still starting. Before, nothing happened and the prompt ran.
- A stop request that arrives late no longer stops the next prompt or a turn the agent started itself.
- The main chat, each subagent and Project Talk now show and stop only their own turn. Before, the main chat could stop a subagent the user was talking to. Subagent chats and Project Talk have their own stop button, and Project Talk shows the approvals it waits for.
- The time until a usage limit resets no longer stays at an old value when you hover over an agent again after a few minutes.
- A Whiteboard post to several agents shows once in the sender's chat, with every recipient, instead of once per recipient.
- The portrait bar at the bottom of the Guildhouse no longer scrolls up and down, and its portraits stay inside the rounded or cut corners.
- A message between agents always shows in both of their chats. Before, one that was delivered right away could be missing until the app restarted.
- An agent held by a usage limit starts no scheduled or teammate turn until the limit resets.
- Claude models that the CLI can run but does not list yet, such as Opus 5.6, show in the model picker.
- Loading the chat history of all agents no longer reads the whole history table, which made other requests wait.
- Typing in the message box stays quick while agents stream replies into a long chat.
- Parts of the guild badge no longer overlap each other on tablets.
- A Claude Code conversation no longer stops with an error after the agent changes its working directory.
- Complete replies no longer say that they were cut off after one live update was dropped. Wrong marks on earlier replies are cleared.
- Messages no longer show through a gap under the message box on phones.
- In Safari on the iPad, the strip above the page follows the theme instead of keeping the light color of the sign-in screen.
- The remote page can be installed on a phone or tablet as its own app, with a proper icon and name. On iPhone and iPad, notifications work only there, and the settings now say so.
- Browsers on tablets no longer show a pale strip above the campus. The bar at the top takes the color of the campus.
- Long file paths in a message wrap, instead of making the whole chat scroll sideways.
- The furniture list in Build Mode scrolls sideways only, also with the mouse wheel.
- The New Quest form on the Whiteboard scrolls with the list, so a long description no longer pushes its button out of reach.
- In the Cyberpunk theme, buttons, filters, chips, bars and selected rows have angular corners everywhere, and toolbars no longer draw a second frame around their buttons.
- When Claude Code reaches a usage limit or another API error, the message shows once, as an error, instead of twice.
- Messages held back by a usage limit go out again when the limit is reset early or overage is turned on, and you can retry one by hand.
- `doctor` and the harness check recognize a signed-out Grok, follow `GROK_HOME`, and no longer leave a session folder behind on every Grok check.
- Agents are told that a message to a teammate is queued, so they no longer report it as undelivered. Tool descriptions and refusals are clearer.
- Open previews stay loaded through a brief reconnect, and artifact tabs open quickly over a slow or unsteady remote connection.
- Browsers and other apps opened by an agent on Windows no longer start hidden or minimized.
- "Open in File Explorer" works for Windows paths that contain commas.
- A Codex agent no longer loses its connection when a tool result is larger than 4 MB, such as an image, or when many updates arrive at once.
- A Codex conversation with many images can be continued again after its CLI was closed. Loading it no longer sends the whole history at once.
- The database grows more slowly. The setting for how much tool output is kept now applies to every CLI, and images returned by Codex tools are no longer stored in it. An update makes one backup instead of one per step, and only the two newest backups are kept.
- Codex usage no longer counts cached input twice. Renamed files show as a move, and `/review` findings appear as the reply.
- Claude Code no longer hangs on MCP forms, reads answers to its questions correctly, and shows a failed compaction instead of spinning forever.
- ACP tool cards keep the right title and status, and reaching the turn request limit no longer counts as a failure.
- Slash commands such as `/compact` look the same after a restart.
- `@` and `#` suggestions work right after Chinese, Japanese, Thai and other text written without spaces.
- The message box, chats, Project Talk and the Whiteboard agree on what counts as an `@` mention. `请问@Gemini，看看` and `(@Gemini)` reach the agent, and an `@Gemini` inside a link or an email address no longer does.
- "Load older messages" keeps going until it reaches a message.
- Retrying a message that failed runs its command again, instead of sending it as plain text, and keeps the project files, artifacts and comments it named.
- Text you typed is no longer lost when you press Escape, click elsewhere or switch views: comments on code and images, commit messages, notes on plans and treats, persona changes, quests and settings.
- The attachment and artifact limits in the settings now apply everywhere. Before, the message box still stopped at 25 MB for a file, 20 files and 100 MB in total, and a quest at 10 MB for a file.
- Ctrl+Z in the message box and the Whiteboard takes back a command, agent or file you picked from the list.
- Fork and branch names, commit messages and the inputs of a project quest are safe from an Enter that only picks a Chinese or Japanese word, like the other fields.
- Claude Code and Codex agents show their task list again. Newer versions of both CLIs offer it only on request. A Claude Code list now also continues in later turns, after a restart, and in turns the agent starts by itself.
- Uploading a file over a slow connection no longer fails after 30 seconds. An upload that is cut off says so and asks you to add the file again.
- Copying a conversation or a full path no longer fails in Safari because the text takes a moment to load. When a browser refuses any copy, the text opens in a dialog to copy by hand, instead of nothing happening.
- Copying the full path of a file or folder also works while the connection to the computer is lost.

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
