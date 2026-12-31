---
description: The driver interface, protocols and abilities of the four CLIs, approval modes, resident sessions and error handling.
---

# CLI drivers

A driver translates the protocol of a CLI into one shared set of requests and events. The daemon and the interface do not need to know who is on the other side.

```mermaid
flowchart LR
  daemon[Daemon] -- DriverRequest --> driver[Driver]
  driver -- JSON lines --> stdin[stdin of the CLI]
  stdout[stdout of the CLI] -- JSON lines --> driver
  driver -- DriverEvent --> daemon
```

## The four CLIs

| | Claude Code | Codex | Antigravity | Grok |
| :--- | :--- | :--- | :--- | :--- |
| Code | `claude/` | `codex/` | `acp/` | `acp/` |
| Start | `claude -p` | `codex app-server` | `agy acp --stdio` | `grok agent stdio` |
| Protocol | stream-json | Similar to JSON-RPC | ACP (JSON-RPC 2.0) | ACP (JSON-RPC 2.0) |
| Steer | Yes | Yes | Yes | Off by default |
| Continue a session | Yes | Yes | Yes | Yes |
| Undo the conversation | Yes | Yes | No | No |
| Undo files | Yes | No | No | No |
| Usage | Sent by the CLI | Sent by the CLI | Read after a turn | Read after a turn |
| Subagents | Through the main agent | Direct | Through the main agent | Through the main agent |

`acp/` also has vendor settings for `gemini --acp` and `opencode acp`, and `byok/` is an HTTPS driver without a CLI. The interface does not offer them at this time.

### Claude Code

- The arguments include `--input-format stream-json --output-format stream-json --include-partial-messages --forward-subagent-text --permission-prompt-tool stdio`.
- Control requests (initialize, change the model, stop, restore files and so on) use the same pipe as normal messages. They are matched by `request_id`, and the answers can arrive in another order.
- Untrusted projects use `--setting-sources user`, which reads only the settings of the user.
- Undo for files needs the file checkpoints of the CLI.

### Codex

- The whole process is a server, and both sides can send requests. The read loop must not wait for its own requests. Otherwise there is a deadlock.
- Each turn passes the reasoning effort, approval policy, reviewer and sandbox, because the CLI does not remember them when a session continues.
- Commands and file changes are matched to approvals by `itemId`.
- Collaboration subagents are separate threads that you can talk to directly.

### Antigravity and Grok

- They use the [Agent Client Protocol](https://agentclientprotocol.com/). Abilities are agreed on in `initialize`, and not guessed from a version number.
- We do not declare the `fs` and `terminal` abilities, so that the CLI uses its own tools for edits and commands.
- Antigravity steers with another `session/prompt`.
- Grok does not ask for approvals by default. The health check reads its configuration and shows a notice in the interface.

## The interface

Both traits are in `crates/acr-drivers/src/trait_def.rs`.

| `AgentDriver` | What it does |
| :--- | :--- |
| `manifest` | Name, tested versions, abilities |
| `probe_health` | Is it installed, does it start, is it signed in? |
| `prepare_launch` | Checks the request and makes a `VerifiedLaunchPlan` |
| `spawn_session` | Starts the CLI and returns the session and its event channels |
| `read_provider_usage` | Reads the account usage |
| `open_btw_session`, `predict_next_prompt` | Side chats and suggestions |
| `read_native_transcript` | Checks a result in the history of the CLI |

| `DriverSession` | What it does |
| :--- | :--- |
| `send_prompt_fenced`, `send_fenced` | Send a request, and refuse it if the fence does not match |
| `send_queued_steer` | Steer |
| `rewind_conversation`, `rewind_files` | Undo |
| `supports_idle_reuse`, `can_switch_model`, `can_downgrade_live` | Can it continue without a restart? |
| `kill_process_tree` | Ends the full process tree and returns the proof |

You must write each method that has no default. The others answer "not supported" by default, and the interface then hides the feature.

## Approval modes

The four modes of the app map to native options of each CLI:

| Mode | Codex policy | Codex sandbox | Codex reviewer | Claude Code mode |
| :--- | :--- | :--- | :--- | :--- |
| Manual | `untrusted` | `workspace-write` | `user` | `manual` |
| Auto Workspace | `on-request` | `workspace-write` | `user` | `acceptEdits` |
| Smart | `on-request` | `workspace-write` | `auto_review` | `auto` |
| Full Control | `never` | `danger-full-access` | `user` | `bypassPermissions` |

ACP CLIs send their requests to us. The driver answers them according to the mode, or passes them on to you. Smart is available if the CLI has an `auto` mode.

If you change this, also change the same table in `docs/architecture.md`. A test compares them.

## Event channels

| Channel | Promise | Used for |
| :--- | :--- | :--- |
| `control` | Always arrives, in order | Approvals, confirmations, end of turn, errors |
| `deltas` | Best effort | Streamed text and progress |
| `snapshots` | Best effort | The full current text, to fill gaps |
| `fault` | Only the latest | The connection is no longer usable |

If the interface cannot keep up, `deltas` drops pieces and marks it, and the full text fills the gap later. A flood of output therefore never holds up an approval or a stop.

## Rules for errors

- A line that cannot be parsed is logged and skipped. It does not end the session.
- A line has 64 MiB at most, and stderr goes to a buffer with a limit, to give the reason later.
- When a pipe breaks, the turn becomes failed or unknown, depending on whether it was confirmed. It is not sent again by itself.
- An error names its cause: which CLI and which step failed, and the limit if one was exceeded.
