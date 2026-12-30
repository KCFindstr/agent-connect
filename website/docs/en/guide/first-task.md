---
description: "Go through the whole process with one small task: request, work, approval, review and commit."
---

# Your first task

This page goes through the whole process with one small task. You need a project with an agent whose CLI is "Ready". If you do not have one yet, see [Install and set up](./install).

## The whole process

```mermaid
sequenceDiagram
  actor you as You
  participant agent as Agent
  participant files as Project folder
  you->>agent: Give the task
  agent->>files: Read the code
  agent->>you: Ask for approval (edit files, run commands)
  you->>agent: Approve or deny
  agent->>files: Change the code and run tests
  agent->>you: Report the result
  you->>agent: Comment on lines (if more work is needed)
  you->>files: Stage and commit
```

## 1. Open the chat of an agent

Select an agent in the guildhouse, or its portrait in the party bar at the bottom. The workbench opens on the right, at the "Conversation" tab.

![The guild workbench on the right side of the guildhouse](../../../src/assets/shots/collab-en.webp)

## 2. Say clearly what you want

A good request usually has three parts: the goal, the limits, and how to know that it is done.

```text
The login page returns a 500 when the password is empty.
Find the cause and fix it. Change only src/auth.
Add a test that reproduces the problem, make it pass,
and tell me what you changed.
```

- Type `@` to refer to a file in the workspace, `#` to refer to an artifact, and `/` for the commands and skills of the CLI.
- Drag screenshots, logs and documents into the input box, or paste them.

Press <kbd>Enter</kbd> to send.

## 3. Watch it work

Below your message you see the thinking, the tool calls and the code changes. Similar steps in a row become one line, for example "Read 6 files". Select the line to see the details.

If the agent made a plan, a **Live task list** above the input box shows how far it is.

If you want to add something, send another message. It waits in the queue. Select "Steer" to put it into the current turn. See [Chat and tasks](./chat#when-the-agent-is-busy).

## 4. Answer approvals

The default of a new project is "Manual". When the agent wants to edit files or run a command, an approval card shows in the chat, and the portrait shows a notice.

Read all of what will run, then select "Approve once", "Always approve in session" or "Deny". The CLI decides which choices there are. After a denial the agent tries another way, or stops and explains.

To get fewer questions, first [trust the folder](./approvals#trust-a-folder), then change to "Auto Workspace".

## 5. Review the changes

After the turn, open "Changes & artifacts" of the agent, or select "Project Changes" in the activity rail.

- See which files each turn changed, or all uncommitted changes.
- Select a line number to write a comment, then send the comments to the agent.
- For a second pair of eyes, select "Ask a peer to review this round" and choose another agent.

## 6. Commit

When all is well, stage the files in the uncommitted changes, write a message and select "Commit". Select "Push" when you need it. The full description is in [Changes, review and Git](./changes).

## If something went wrong

Select "Undo from here" on the message that you sent. Claude Code can restore the conversation and the files it edited. Codex goes back in the conversation only, and files stay as they are. Antigravity and Grok do not support it. Changes made by commands are not undone, so it always pays to commit before you let an agent work.

## Next

- [Add another agent](./agents#add-an-agent) to the same project
- Let them [work as a team](./teamwork)
- Save prompts that you use often as [Project quests](./teamwork#project-quests)
