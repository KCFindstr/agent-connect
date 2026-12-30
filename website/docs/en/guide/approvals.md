---
description: Folder trust, the four approval modes, the differences between CLIs, and how to answer an approval.
---

# Trust and approvals

Two things decide what an agent can do: if you **trust the folder**, and the **approval mode** of the agent. The first is about the configuration inside the repository, the second is about the actions of the agent.

## How an action gets its go-ahead

```mermaid
flowchart TD
  act[The agent wants to do something] --> cli{{The CLI checks its mode}}
  cli -- No question needed --> run[It runs]
  cli -- Must ask --> smart{{Smart mode, and the<br/>reviewer allows it?}}
  smart -- Yes --> run
  smart -- No --> card[An approval card shows<br/>The agent waits]
  card --> you{{Your decision}}
  you -- Approve --> run
  you -- Deny --> no[The agent is told<br/>and tries another way]
```

The app does not invent its own permission rules. It translates the mode that you select into the native options of each CLI, and shows you the requests that the CLI makes.

## Trust a folder

A repository can contain things that run by themselves, for example Hooks, MCP servers, custom commands and permission settings. For this reason each new folder is **not trusted** at first:

- These settings in the repository do not load. Your own global configuration is not affected.
- Agents can use only "Manual".
- Scheduled wake-ups do not start.

Select "Review folder" to see the Hooks, MCP servers, commands, plugins, skills and instruction files in it. If all is well, trust the folder.

::: info What if it changes later?
If `.codex/`, `.claude/settings.json`, `.claude/settings.local.json` or `.mcp.json` changes, the app isolates these settings again and asks you for another review.
:::

Trust only repositories whose origin you know. Trust does not allow all actions. The approval mode still applies.

## The four approval modes

| Mode | Good for |
| :--- | :--- |
| Manual | Repositories you do not know, or when you want to see each step |
| Auto Workspace | Everyday work: no question for file edits, a question for the rest |
| Smart | The reviewer of the CLI looks first, and asks you in case of doubt |
| Full Control | Long tasks in an isolated environment, at your own risk |

What the agent asks you about:

| Mode | Codex | Claude Code | Antigravity, Grok |
| :--- | :--- | :--- | :--- |
| Manual | Edits, commands, network, outside the workspace | Edits, commands, network, outside the workspace | Edits, commands, network, outside the workspace |
| Auto Workspace | Network, outside the workspace (commands run in a sandbox) | Commands, network, outside the workspace | Commands, network, outside the workspace |
| Smart | The CLI reviews, then decides if it asks you | The CLI reviews, then decides if it asks you | The CLI reviews, then decides if it asks you |
| Full Control | Nothing, and no sandbox | Nothing | Nothing |

- Reading files and the tools of the guildhouse and whiteboard need no approval.
- In all modes, questions that an agent asks you still arrive.
- Smart needs support from the CLI version, the model and the account. If it is not available, the app uses "Auto Workspace" for the time being. You can change this to "Manual" in the settings.
- For Grok, first [turn on approvals in its own configuration](./install#approvals-in-grok). Otherwise it runs its tools directly.

::: danger Full Control
The agent can run any command without permission, also delete files and use the network. Use it only in an environment that you can throw away, and commit your code first.
:::

### Where to set it

- **One agent**: in the profile, or below the input box.
- **A whole project**: Project Showcase → Permissions & Guardrails. "Apply to all" also changes the agents that are already there.
- **New agents**: on the settings page of each CLI.

If you change the mode while the agent works, it applies from the next turn.

## Answer an approval

The card shows the risk, the working folder, and the full command or change. If it is long, select "Load full payload" and read it before you decide.

| Choice | Result |
| :--- | :--- |
| Approve once | Allows only this one |
| Always approve in session | Similar actions do not ask again until the session ends |
| Always approve | The CLI remembers it and does not ask again |
| Deny | It does not run, and the agent looks for another way |
| Cancel | It does not run, and the current turn stops |

The CLI decides which choices there are. The app does not add any. If a request was already answered elsewhere, for example in the native CLI, the card says so.

If a command contains hidden characters that change the direction of the text, the card marks them, so that what you read is what runs.

### Risk

| Level | Usually |
| :--- | :--- |
| Low | Reading and searching |
| Medium | File edits, web access, and most commands of Claude Code |
| High | Deletion, forced actions, `git push`, and all commands of Antigravity and Grok |

The level is only a hint for you, and it decides [which requests you can approve on a phone](./remote#what-a-phone-can-approve). It is a rough estimate. Always go by the command itself.

## Questions from agents

When an agent needs a decision from you, it sends a question card with single choice, multiple choice or free text. Secret answers are masked and are not written to the chat or the log.
