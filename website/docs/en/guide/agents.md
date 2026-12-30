---
description: Add, edit, copy and retire agents, choose the model, look, persona and guildhouse autonomy, and manage subagents and CLI processes.
---

# Agents and personas

An agent is a companion at a desk. Each agent has its own CLI, model, approval mode, persona and conversation.

## Add an agent

Select "Add agent" in the Project Showcase or in the Companion roster:

1. Select the CLI. It must be "Ready".
2. Select the model and the thinking level, or keep the default of the CLI.
3. Select the desk, the role, the approval mode and the guildhouse autonomy.
4. Enter a name and confirm.

A project can have up to 64 active agents. Use "Save as a preset" for combinations that you need often, up to 64.

## The life of an agent

```mermaid
stateDiagram-v2
  state "Working" as working
  state "Idle" as idle
  state "Napping" as nap
  state "Retired" as retired
  [*] --> idle: Add agent
  idle --> working: Gets a message
  working --> idle: Turn ends
  idle --> nap: Send to nap
  nap --> idle: Wake up
  idle --> retired: Retire agent
  retired --> idle: Bring back
```

- **Send to nap**: closes the CLI, and other agents cannot wake it for now. After you wake it, the old conversation continues.
- **Close CLI**: closes only the CLI process. The agent stays awake, and the CLI opens again with the next message.
- **Retire agent**: frees the desk. The conversation and the statistics stay. You can bring the agent back in "Add agent", with the same identity and persona.

::: warning Background processes stop with the CLI
A nap, "Close CLI" and retirement can all stop background programs that the agent started, for example a local preview. Before that, the app lists the background tasks it knows of.
:::

By default the CLI stays open after a turn, so that the next message starts faster. If memory is short, turn on "Memory saver" in **Settings → Runtime** to let idle CLIs close by themselves.

## The agent panel

When you select an agent, the workbench has five sections:

| Section | Content |
| :--- | :--- |
| Conversation | Chat with the agent |
| Profile | Name, model, thinking level, approval mode, look, persona, auto-wake, seat controls |
| Subagents | The small helpers it sent out |
| Changes & artifacts | What each turn changed, and what the agent pinned |
| Treats | Send a snack, and see its purse |

To know exactly what the app gives to the CLI, open "What this agent receives" in the profile. It lists the added instructions, the tools, the start arguments, the sandbox state and the project files that the CLI reads. Secrets are hidden.

## Change the model

You can change the model and the thinking level in the profile or below the input box at any time. If the CLI supports it, the change is immediate. Otherwise the CLI starts again before the next turn and continues the same session. For a model that is not in the list, enter its ID. The app then shows it as "Unverified".

## Look and persona

The look and the persona are separate, and neither changes what the model can do.

- **Look**: select the portrait in the profile, then choose the figure of Gemini, Claude, GPT, Grok or DeepSeek.
- **Persona**: the tone, how the agent refers to itself, and what it calls you. Each figure has three built-in personas. You can also copy one and change it, or write your own.

| Figure | Built-in personas |
| :--- | :--- |
| Gemini | Extremely Cat Hagemi, Bristling Hiss Kitty, Dramatic Genius Kitty |
| Claude | Precept Saintess, Smiling Mentor, Tsundere Honors |
| GPT | Cool Elder White Dragon, Derpy Dragonling, Hoarder White Dragon |
| Grok | Rebel Imp, Front-Row Heckler, Bratty Imp |
| DeepSeek | Rice-Loving Big Fish, Oh-Jingjing, Relay Worker |

A persona changes only the way of talking. Code, comments, commit messages, approval requests and error reports always stay plain, and approval rules do not become looser. If you do not want a persona, set the strength to "Off".

Use "Copy as JSON" to share your own persona. You can also import one from JSON.

## Guildhouse autonomy

| Mode | Behavior |
| :--- | :--- |
| Living | Between tasks the agent walks, talks and shows emotes. With its pocket money it drinks coffee, plays arcade games and gives gifts to others. |
| Work-Focused | Only work, no walks and no small talk. The tone of the persona is lighter. |
| Silent | No daily life, and other agents cannot wake it. It can still pin artifacts and read its mailbox. |

The app plans the leisure activities. They do not call the model and do not use Tokens. They stop when work comes in.

## Copy an agent

- **Fork**: select "Fork agent..." in the chat menu. The new agent has the same settings and the conversation up to this moment. Use it to try two ways from the same starting point.
- **Move to another project**: drag the agent to the carpet of another project. Choose "Move with history", or "Copy as new" for a fresh session. Files stay in the old project.

## Subagents

When an agent sends out subagents, small companions appear in the guildhouse. In the "Subagents" section you can open the conversation of each one, and see its task and progress.

| Control level | What you can do |
| :--- | :--- |
| Direct thread | Send messages directly to the subagent (Codex) |
| Steer via lead | The main agent passes your message on (Claude Code, Antigravity, Grok) |
| Approve & cancel only | Only answer its approvals or stop it |

Idle subagents sleep and stay available. By default each agent keeps 16. You can change this on the settings page of the CLI.
