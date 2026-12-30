---
description: The input box, attachments, the prompt queue, steering, side chats, undo and history search.
---

# Chat and tasks

Each agent has its own conversation. This page shows how to write messages, how to add something while the agent works, and how to go back.

## The input box

| Input | What it does |
| :--- | :--- |
| `@` | Find and refer to a file in the workspace, or mention another agent |
| `#` | Refer to an artifact |
| `/` | Commands and skills of the CLI, and plan mode |
| <kbd>Enter</kbd> | Send |
| <kbd>Shift</kbd>+<kbd>Enter</kbd> | New line |
| <kbd>↑</kbd> | With the cursor in the first line: bring back an earlier message |

If you prefer <kbd>Enter</kbd> for a new line, turn off "Press Enter to send" in **Settings → Chat**. Then <kbd>Ctrl</kbd>+<kbd>Enter</kbd> sends.

In a list, a new line starts the next item: `1.` is followed by `2.`, and bullets, checklists and quotes go on too. Press <kbd>Tab</kbd> or <kbd>Shift</kbd>+<kbd>Tab</kbd> to change the level. A new line on an empty item ends the list.

Below the input box you can change the model, the thinking level and the approval mode. You also see how much of the context is in use.

### Attachments

Select files, paste them, or drag them in. On the desktop, one file can have up to 25 MB, and one message up to 20 files and 100 MB in total. You can raise these limits in **Settings → Data**. On the Windows desktop, a file from the workspace becomes an `@` reference when you drag it in, not a copy. When you paste a very long text, it becomes an attachment.

### Suggest the next prompt

After an agent is done, the empty input box can show a gray suggestion. Press <kbd>Tab</kbd> or <kbd>→</kbd> to take it, or swipe right on a touchscreen. Nothing happens until you send it.

Each CLI has its own switch. It is off for Antigravity by default, because each suggestion uses about 16,000 input Tokens.

## When the agent is busy

```mermaid
flowchart TD
  send[You send a message] --> busy{{Is the agent working?}}
  busy -- Idle --> start[A new turn starts at once]
  busy -- Working --> queue[The message goes into the queue]
  queue --> choice{{Do you select Steer?}}
  choice -- Yes --> steer[It goes into the current turn<br/>The agent sees it at the next step]
  choice -- No --> wait[It is sent when the turn ends]
```

Messages in the queue show above the input box, up to 32 per agent. For each one you can select:

- **Steer**: put it into the current turn. Good for one more detail or a correction. A slash command cannot steer and runs in the next turn.
- **Edit**, **Remove**: change it at any time before it is sent.
- **Send now**: if the agent is stopped or napping, the queue is paused. This sends the message at once.
- **Retry now**: if the message waits for a usage limit, clear the saved limit and try again.

Claude Code, Codex and Antigravity support Steer. Grok does not support it by default, and the message waits for the next turn.

To stop the agent at once, select "Stop" next to the input box.

## Read a reply

- **Thinking**: closed by default. Select it to read.
- **Tool calls**: reading files, searching, running commands and so on. Similar steps in a row become one line, and failed ones are marked. Open one to see input and output, or the raw JSON.
- **Code changes**: a diff with line numbers. Select it to open the [diff viewer](./changes).
- **Live task list**: Codex plans, Claude to-dos and Antigravity steps show above the input box.
- **Background tasks**: timers, background commands and background agents that are still running show above the input box. You can stop each one.
- **Files and images**: images, videos and audio show in the reply. Other files show as cards.
- **HTML previews**: agents can draw charts and small widgets in a reply. See [Artifacts](./workbench#artifacts).

To keep long content closed, or always open, see **Settings → Chat → Display**.

## Side chats

While an agent works, you may only want to ask "What does this function do?". Type `/btw` and your question. A side chat opens as soon as you send it, without the queue.

![The side chat panel](../../../src/assets/shots/btw-en.webp)

- The answer is read-only. It changes no files and does not affect the current turn.
- It starts from the latest state of the main conversation, so it knows what happened before. If the CLI does not support Fork, it uses a new read-only session.
- Each agent can keep several side chats. They show above the input box and are still there after you restart the app, until you close them.
- To tell the main conversation about the result, type `@` there and select the side chat. It goes along with your next message.

## Undo from here

Select "Undo from here" on a message that you sent, to go back to the state before it. The prompt returns to the input box.

| CLI | Conversation | Files |
| :--- | :---: | :---: |
| Claude Code | Yes | Restores the files that it edited |
| Codex | Yes | Stay as they are |
| Antigravity, Grok | No | No |

- Changes made by commands are not undone, for example `rm` or a code formatter.
- Files that somebody else changed later stay as they are, and the app lists them for you.
- A running turn must end first.

## Search, copy and export

- **Search history**: <kbd>Ctrl</kbd>+<kbd>Shift</kbd>+<kbd>F</kbd> searches the chats, turns, whiteboard posts, tasks and agent messages of all projects.
- **Copy or export**: the menu at the top right of the chat copies the whole conversation, or exports it as Markdown.
- **Fork**: the same menu makes [a new agent](./agents#copy-an-agent) with the context so far.

## Commands of the CLI

Type `/` to see commands and skills. A tag shows who runs each one:

| Tag | Meaning |
| :--- | :--- |
| Native | Goes to the CLI as it is |
| Mapped | The app uses an interface of the CLI to do it |
| Guild | The app does it itself |
| Terminal | Needs a full terminal. Run it in your system terminal, for example `/login` and `/config`. |
| Blocked | Not available for safety reasons |
