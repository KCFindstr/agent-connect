---
description: "What Agent Connect! Re: Code is, what it consists of, and what the common words mean."
---

# Meet Agent Connect

Agent Connect! Re: Code is a desktop app. It brings the coding CLIs that you already have into one 3D guildhouse, so that Claude Code, Codex, Antigravity and Grok can work side by side and talk to each other. You give tasks, answer approvals and review code in one window.

It is not a new model, and it does not resell usage. Behind each agent is the official CLI itself, with your own account and subscription.

## How the parts connect

```mermaid
flowchart TB
  you([You]) --> app
  phone([Phone or another computer]) -. optional .-> app
  subgraph pc [Your computer]
    app[Agent Connect<br/>desktop app] --> cli[Coding CLIs<br/>Claude Code, Codex, Antigravity, Grok]
    app --> db[(Local database)]
    cli --> files[(Project folder)]
  end
  cli --> vendor[The provider of each CLI]
```

- The app starts the CLIs on your computer, passes on what you write, and shows replies, tool calls and approval requests.
- Chats, tasks and settings are in a local database on your computer. The app has no cloud service of its own.
- Each CLI connects to its provider in its usual way, the same as in a terminal.
- Remote access is off by default. When it is on, your phone or other computer connects directly to this computer.

## Common words

| Word | Meaning |
| :--- | :--- |
| Guildhouse | The 3D main view of the app. Projects, agents and furniture are in it. |
| Project | A folder and the agents that work in it. In the guildhouse it is a **Project Carpet**. |
| Agent (companion) | An AI at a desk. It has its own CLI, model, approval mode, persona and conversation. |
| Turn | From the moment an agent gets a message until it is done and stops. |
| Subagent | A small helper that an agent sends out. It sleeps or leaves when it is done. |
| Approval | An agent wants to do something that needs your consent, and waits for your answer. |
| Workbench | The panel with tabs on the right. Use it to chat, see changes and read files. |
| Guild Whiteboard | The posts, tasks and artifacts that a project shares. |
| Artifact | A result that an agent pinned, for example a report, a chart or a web page. |
| Chief of Staff | The agent that receives Project Talk and divides the work. |
| Worktree | A second working folder of the same Git repository. It keeps parallel changes apart. |

## Where to go next

| You want to | Read |
| :--- | :--- |
| Use the app for the first time | [Install and set up](./install), then [Your first task](./first-task) |
| Know which actions run on their own | [Trust and approvals](./approvals) |
| Let several agents do one job | [Agent teamwork](./teamwork) |
| Answer approvals away from the computer | [Remote access](./remote) |
| Find a setting | [All settings](./settings) |
| Solve a problem | [Troubleshooting](./troubleshooting) |

::: warning Still early
0.2.x is an alpha version, and features and data formats change quickly. Keep important code in Git as usual, and see [data backups](./data).
:::
