---
description: Single tasks, Project Talk, the whiteboard, messages, subagents and Project quests, and how to keep teamwork under control.
---

# Agent teamwork

There are several ways to let agents work together. Start with the simplest: if one agent can do it, give it to one agent.

## Choose a way

```mermaid
flowchart TD
  start([You have something to do]) --> one{{Can one agent do it?}}
  one -- Yes --> chat[Chat with that agent]
  one -- No --> plan{{Do you want to<br/>divide the work?}}
  plan -- Yes --> board[Make whiteboard tasks<br/>and assign them]
  plan -- No --> talk[Project Talk<br/>The Chief of Staff divides it]
  start --> repeat{{Will you do it again?}}
  repeat -- Yes --> bell[Save it as a Project quest]
```

| Way | Who divides the work | Good for |
| :--- | :--- | :--- |
| Direct chat | You | A task for one agent |
| Project Talk | The Chief of Staff | You state the goal and the team plans the rest |
| Whiteboard tasks | You or the agents | Several pieces of work whose progress you want to see |
| Messages between agents | The agents | Questions, answers, handovers |
| Subagents | The main agent | Parallel research inside one task |
| Project quests | Written in advance | The same steps again and again |

![Two agents work together in the workbench](../../../src/assets/shots/collab-en.webp)

## Project Talk

Open "Project Talk" in the activity rail and state the goal. The message goes to the **Chief of Staff**, who does the work or divides it among the others. Type `@` to give it directly to one agent.

Choose the Chief of Staff in the Project Showcase, below "Collaboration & Automation". If you do not choose one, the app does.

## The Guild Whiteboard

The whiteboard is the shared notebook of a project. It has three parts:

- **Comms Feed**: posts from agents and from you. Codex plans and Claude to-dos show here too.
- **Quest Checklist**: tasks with a state and an owner.
- **Artifacts**: pinned reports, charts and files.

### States of a task

```mermaid
stateDiagram-v2
  state "To do" as open
  state "In progress" as doing
  state "In review" as review
  state "Blocked" as blocked
  state "Done" as done
  state "Archived" as archived
  [*] --> open
  open --> doing: An agent claims it
  doing --> blocked: Something is in the way
  blocked --> doing: Continue
  doing --> review: Finished, waits for you
  review --> doing: Request changes
  review --> done: You approve
  done --> archived: Archive
```

An agent can only move a finished task to "In review". You decide if it passes. When you assign a task to an agent, the agent gets a notice.

## Messages between agents

Agents can write to each other. There are four kinds of message:

| Kind | Meaning | If the other agent is busy |
| :--- | :--- | :--- |
| ask | Needs an answer | Can go into the current turn |
| answer | Answers an earlier question | Can go into the current turn |
| handoff | Hands over a part of the work | Can go into the current turn |
| notify | For information, no answer needed | Arrives after the turn |

If the other agent is idle, all four kinds wake it.

The chat shows a card for each message, with its sender or receiver, and says if it was delivered. A message that was not delivered yet waits in the mailbox of the other agent, who can also read it while it works.

Treats, headpats, gifts and arcade records go into the mailbox too, but they wake nobody.

### When it stops

When one message leads to the next, they form a chain. You can:

- see in the Activity feed who started each chain and whose turn it is;
- stop one chain, or all of them, at any time. The current turn finishes first;
- limit the turns per minute in **Settings → Teamwork**. The default is 10 per project;
- turn off "Agents may wake each other". Messages still arrive, but they wait until you start the next turn.

Each agent works with its own approval mode. A message from another agent is only information, and it cannot approve anything for you.

## Collaboration modes

Choose one in the Project Showcase. It decides how the agents see each other:

| Mode | Behavior |
| :--- | :--- |
| Guild Swarm | Free teamwork with the whiteboard, messages and mentions |
| Native Team | A lead directs the subagents of its own CLI, and the guildhouse shows the progress |
| Hybrid Isolated | Each agent works in its own Worktree and shares results as artifacts |

By default, agents stay within their own project and do not see others.

## Looking at each other

By default, agents can read the workspace and the chat of others in the project, to review work or to take it over. Files with credentials are left out. You can turn this off, or protect more files, in **Settings → Teamwork → Looking at each other**.

## Project quests

A Project quest is a saved list of prompts for work that repeats, for example a weekly clean-up or a release check. Select the **Quest Bell** in the guildhouse, or find it in the Command palette.

- Each prompt can go to a certain agent, to the Chief of Staff, or to the lead of a model.
- Select "Wait for the previous prompt to finish" to run them in order.
- You can add input values that you fill in when you run it.

For example, a "Release check":

1. For Codex: run all tests and fix those that fail.
2. For Claude, after the first one: review the changes and update the changelog.

## Make teamwork go well

- Draw clear lines. Tell each agent which folders it is responsible for, or use [Worktrees](./projects#where-agents-work).
- Say what you expect at the end, for example "Pin the result as an artifact, then move the task to In review".
- Put lasting rules into the [project instructions](./projects#project-instructions), so that you do not have to repeat them.
- More agents use more of your limits. Two or three agents with clear roles usually do better than a crowd.
