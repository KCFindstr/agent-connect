---
description: "From Send to the saved reply: admission, scheduling, starting the CLI, events, the end of a turn, and recovery."
---

# The path of a message

This page follows one prompt all the way. After it you know where queues, steering, approvals and recovery take place.

## Overview

```mermaid
sequenceDiagram
  participant ui as Front end
  participant adm as Admission
  participant q as Scheduler
  participant sup as Supervisor
  participant drv as Driver
  participant cli as CLI
  ui->>adm: Prompt + number
  adm->>adm: Check, compare, save as queued
  adm-->>ui: Receipt
  adm->>q: New work
  q->>sup: Your turn
  sup->>drv: Open or reuse
  drv->>cli: StartTurn
  cli-->>drv: Text, tool calls
  drv-->>sup: Shared events
  sup-->>ui: Live updates
  opt Needs approval
    cli-->>drv: Request
    drv-->>ui: Approval card
    ui->>drv: Decision
    drv->>cli: Answer
  end
  cli-->>drv: End of turn
  sup->>sup: Save, free the seat
```

## 1. Admission

The code is in `acr-core/src/sqlite/operations.rs`. In one transaction it does this:

1. It calculates the SHA-256 of the request.
2. It looks for the request number. If the number and the content are the same, it returns the first receipt. If the content differs, it returns `IDEMPOTENCY_CONFLICT`.
3. It checks the length of the queue, which is 32 per agent at most.
4. It saves a row in `operations` with the state `queued` and all data that the dispatch needs.

From here on the prompt cannot get lost, even if the app closes at once.

## 2. Scheduling

Each agent has only one turn at a time. Work that waits is sorted by priority:

| Priority | Source |
| ---: | :--- |
| 0 | Messages that you send directly to the agent |
| 1 | Project Talk |
| 2 | Wake-ups: messages from other agents, schedules |

Before the start, there are more checks: the limit of parallel turns in the project, naps, the state of the CLI, usage limits, and wake-ups per minute. If the operation cannot start yet, it stays in the queue with the reason.

## 3. Dispatch

The code is in `acr-daemon/src/runtime_manager/dispatch.rs`:

| Step | Function | What it does |
| :--- | :--- | :--- |
| Prepare | `prepare_dispatch` | Reads the agent, project, trust and settings again, and puts the instructions together |
| Open a session | `open_dispatch_session` | Reuses the resident CLI, or starts a new one with checked arguments |
| Register | `register_dispatch` | Registers the turn, so that stop, steer and approvals can find it |
| Run | `run_managed_turn` | Sends the prompt and handles events until the end |
| Finish | `finish_dispatch` | Saves the result and the usage, and decides if the CLI stays open |

The lock of the agent is held from the start to the end. The lock on the project policy is held only until the registration. For this reason a running turn does not hold up other agents.

## 4. States of an operation

```mermaid
stateDiagram-v2
  [*] --> queued
  queued --> dispatching: Its turn comes
  queued --> interrupted: Removed
  dispatching --> accepted: CLI confirms
  dispatching --> failed: Start fails
  dispatching --> indeterminate: Lost after sending
  accepted --> completed: Normal end
  accepted --> failed: Error
  accepted --> cancelling: You select Stop
  cancelling --> interrupted: Stopped
  accepted --> indeterminate: Process crashes
  indeterminate --> completed: Found in history
  indeterminate --> failed: Found in history
  completed --> [*]
  failed --> [*]
  interrupted --> [*]
```

`completed`, `failed` and `interrupted` are final. `indeterminate` means that the result is not known. The driver tries to find it in the history of the CLI. If that is not possible, the operation waits for your decision. `OperationState::can_transition_to` has the allowed changes, and all others are refused.

## 5. Events

The driver translates the output of the CLI into shared `DriverEvent` values and sends them over two channels:

| Channel | Content | When it is full |
| :--- | :--- | :--- |
| Control | Approvals, questions, end of turn, errors, usage | Waits, never drops |
| Deltas | Streamed text, thinking, progress | Drops pieces and marks it. The full text fills the gap later. |

The publisher queue between them has a total limit of 16,384 batches and 64 MiB. If a CLI produces output much faster than the interface can handle it, the connection ends with a clear error. It does not use memory without a limit.

Full texts, tool calls and file changes go to `chat_entries` and `turn_file_changes`. Streamed pieces go only to the interface.

## 6. Steering

When you select "Steer" while an agent works, or another agent asks a question, the path is `SteerTurn`:

1. Make sure that the turn is still running.
2. Send it in the way of the CLI: `turn/steer` in Codex, another user message in Claude Code, another `session/prompt` in Antigravity.
3. Wait for the confirmation of the CLI. Without one, the message goes back to the front of the queue for the next turn.

## 7. After the turn

By default the CLI stays open as a resident session, managed by `pinned.rs`:

- The next prompt uses it again and saves the start time.
- Background subagents and timers go on between turns. If they wake the agent, this shows as a new reply.
- If the approval mode, the model or the environment changes and the CLI cannot switch while it runs, it is closed and opened again with the same session.
- With "Memory saver", it closes after some idle time, but not while there are background tasks or open approvals.

## 8. Restart and recovery

When the daemon starts, it looks at the operations that did not end:

| It stopped at | What happens |
| :--- | :--- |
| `queued` | Stays in the queue |
| `dispatching`, `accepted`, `cancelling` | Becomes `indeterminate`, then is compared with the history of the CLI |
| Waiting for a usage limit | Is read from `quota_resumes` and goes on waiting |

Old events and approvals carry the old `daemonEpoch` and do not affect the new run.
