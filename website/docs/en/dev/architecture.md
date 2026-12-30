---
description: Processes, layers, data flow, and a few design principles that hold everywhere.
---

# System overview

## The whole picture

```mermaid
flowchart TB
  subgraph ui [Interface]
    desk[Desktop window<br/>React + Three.js]
    browser[Browser on a phone or computer<br/>Same front end]
  end
  subgraph proc [Desktop process]
    tauri[Tauri shell<br/>window, tray, updates, permissions]
    daemon[Daemon<br/>acr-daemon]
    store[(SQLite)]
  end
  subgraph clis [CLI of an agent]
    cli[Claude Code / Codex<br/>Antigravity / Grok]
    shim[acr mcp serve]
  end
  desk <-- Tauri IPC --> tauri --> daemon
  browser <-- HTTP + WebSocket --> daemon
  daemon --> store
  daemon <-- stdin and stdout --> cli
  cli --> shim
  shim -- Named pipe or Unix socket --> daemon
```

- **The daemon** is the only authority. It decides who may do what and when, and writes the result to the database.
- **The desktop shell** contains the daemon in its own process and does only windows and system integration. Without a desktop, `acr-daemon` runs alone.
- **The front end** keeps no business state. It gets a snapshot from the daemon and updates it with events.
- **The CLIs** are separate processes that talk to their driver over stdin and stdout. To call room tools, a CLI starts `acr mcp serve`, which connects back to the daemon.

## Layers

| Layer | Does | Does not |
| :--- | :--- | :--- |
| Front end | Display, input, optimistic updates | Decide permissions |
| Transport | Tauri IPC, or HTTP + WebSocket | Contain business rules |
| Daemon | Admission, scheduling, teamwork, approvals | Parse the private formats of a CLI |
| Drivers | Translate shared requests to a CLI protocol, and its output back | Write to the database |
| Core | Types, rules, storage | Use the network or start processes |

## Design principles

### A thin layer

What a CLI can already do, for example sessions, approvals, sandboxes, subagents and undo, we use as it is and do not build again. Our part is what lies between the CLIs: the guildhouse, the whiteboard, messages, scheduling and one interface for all.

### One writer

Only one daemon at a time uses a data folder. It locks the `.lock` file when it starts, and all writes go through one SQLite connection. There are no conflicts between writers.

### Fences

Each start of the daemon gets a higher `daemonEpoch`, and each connection to a CLI has its own `connGen`. All events and requests carry them. A late message from an earlier run has the wrong number and is dropped.

### Idempotency

Each write has a request number from the client. If the same number arrives again with the same content, the first result comes back. With other content, the request is refused. For this reason a network retry never sends a prompt twice.

### No second send in doubt

If the process crashes after a prompt was sent but before it was confirmed, we cannot know if the CLI started to work. Such an operation becomes `indeterminate`. It waits for your decision and is not sent again by itself.

### Closed by default

Unknown folders are not trusted, remote access is off, and an unknown state of a CLI counts as not available. See [Security model](./security).

## The live state of an agent

The state of an agent has five independent sides. The animations and texts in the interface come from them:

| Side | Examples |
| :--- | :--- |
| Connection | Is a CLI connected, and which generation? |
| Operation | Is there a turn, and at which stage? |
| Waiting | Approvals and questions without an answer |
| Workspace | Does it hold the write lock? |
| Account | Signed in, expired, rate limited, limit reached |

Because they are separate, they do not overwrite each other. For example, when an approval arrives, the fact that a turn is running does not change.

## How data flows

```mermaid
sequenceDiagram
  participant ui as Front end
  participant d as Daemon
  participant db as SQLite
  ui->>d: Get a snapshot
  d-->>ui: Snapshot + daemonEpoch
  ui->>d: Write request with a request number
  d->>db: Write in one transaction
  d-->>ui: Receipt
  d-->>ui: Event with only what changed
```

Building and settings show their result in the interface first. If the daemon refuses, the interface goes back and says why.

## Read next

- [The path of a message](./turn): everything from Send to the database
- [CLI drivers](./drivers): how the four CLIs differ
- [Database and schema steps](./storage): the main tables and the rules for upgrades
