---
description: What each settings page contains, the default values, and when a change applies.
---

# All settings

Press <kbd>Ctrl</kbd>+<kbd>,</kbd> to open the settings. The search box at the top finds each setting by its name. Most changes apply at once, and the others say so next to the setting.

::: info When does it apply?
Environment variables, start arguments and the interface language reach an agent when its CLI starts the next time. The app does not interrupt an agent for this. To apply them now, use "Close CLI" in the agent panel.
:::

## CLIs

Claude Code, Codex, Antigravity and Grok each have a page. At the top are the state, the sign-in and the account usage.

| Setting | Default | Notes |
| :--- | :--- | :--- |
| Starting model, Thinking level | CLI default | For agents that you add later |
| Approval mode | Manual | For agents that you add later |
| Suggest the next prompt | On, off for Antigravity | Only fills the input box, never sends |
| Continue once the limit resets | On | See [When a limit is reached](./automation#when-a-limit-is-reached) |
| Recheck limits while waiting | Every hour | 30 minutes to 6 hours |
| /btw: Model, Thinking level | Same as the main chat | A side chat can use a smaller model |
| /btw: Longest wait | 120 s | 30 to 600 s |
| Extra start arguments | Empty | Arguments about permissions and the sandbox are refused |
| Environment variables | Empty | Saved encrypted. The values are not shown again. |
| Configuration folder | Default folder | To keep accounts or configurations apart |
| Status check timeout | 18 s | 5 to 120 s |
| Where to look for it first, More folders to look in | Default | If the CLI is not found, or the wrong version is used |
| Idle subagents kept | 16 | 1 to 64, for Claude Code and Codex |

### Settings of one CLI only

| CLI | Setting | Default |
| :--- | :--- | :--- |
| Claude Code | Settings it reads (yours, the project's, or all) | Automatic, by the trust of the folder |
| | Show thinking summaries | On |
| | Turn off hooks, Skip its own MCP servers | Off |
| | Save file checkpoints | On. Without them, file changes cannot be undone. |
| | Hide secrets from commands it runs | Automatic |
| | Wait after a rate limit | 60 s |
| Codex | Reasoning summary | Automatic |
| | Network inside the sandbox | Follow the approval mode |
| | Where /review runs | This chat |
| | List hidden models | Off |
| | More writable folders, Variables commands cannot see | Empty |
| Antigravity | Model for suggestions | Built-in choice |
| | Send telemetry, Load default plugins and rules | On |
| | Keep the sandbox under Full Control | Off |
| | Take new messages while working | Automatic |
| Grok | Take new messages while working | Off |
| | Share one background process | Off |

## Agents

| Page | Common settings | Default |
| :--- | :--- | :--- |
| New agents and projects | Persona strength | Standard |
| | What agents call you | Empty |
| | Agents running at once | No limit, or 1 to 16 |
| | Use worktrees | Off, prefix `acr/` |
| | When Smart approval is unavailable | Auto in workspace |
| Teamwork | Agents may wake each other | On |
| | Turns per minute at most | 10. Or 1 to 120, or no limit. |
| | Warn after a long exchange | 50 turns |
| | Agents stay within their project | On |
| | May read each other's workspace, chat | On |
| | Default interval of wake-ups | 120 minutes |
| | Missed while the computer slept | Skip |
| Usage limits | Limit left turns amber, then red | 30%, 10% |
| | Read usage after turns, at most every | 5 minutes, only for Antigravity and Grok |
| Project trust | See and change the trust of each folder | Not trusted |

## Interface

| Page | Content |
| :--- | :--- |
| Appearance | Theme, lighting, interface size, reduced motion, language, times, graphics and frame rate |
| Guildhouse | Walks, outings, bubbles, nameplates, sleeping subagents, and the tab that opens when you click a character |
| Chat | Send with Enter, long pastes, order of commands, what opens and scrolls by itself, size of media that loads by itself |
| Code and changes | How a diff looks, editor and terminal, `@` file search, Git, the review prompt |
| Sound and notices | Volume, a sound for each event, ambience, when to notify, how long a notice stays |
| Shortcuts | The full list of shortcuts |

## System

| Page | Setting | Default |
| :--- | :--- | :--- |
| This computer | Start with the computer, Start in the tray only | Off |
| | The close button | Stays in the tray. It can also quit or ask. |
| | Check for and download updates, how often | On startup only, or every 6, 12 or 24 hours |
| | Install updates when quitting | Off |
| Remote Companion | Port | 41732, applies after a restart |
| | How long a phone or Remote PC stays signed in | 24 hours, 168 hours |
| | Pairing code lasts | 3 minutes |
| | Connections at once | 32 |
| Data | How long to keep, size limits | See [How long data is kept](./data#how-long-data-is-kept) |
| Runtime | Memory saver | Off |
| | Wait for a mid-turn message to arrive | 60 s |
| | Ports for agents | From 43000, 16 per agent |
| | Python uses UTF-8 | On |
| Developer | Developer mode | Off. When it is on, the activity rail shows "Log". |
| | Detail | Warnings |
| About | Version, updates, setup, licenses and credits | |

A Remote PC can change most settings. Those marked "Can only be changed on the computer itself", for example the passphrase and the network address, need the host.
