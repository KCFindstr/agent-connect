---
description: "What it takes to support a new CLI: choose a way, write the driver, register it, add the interface and test it."
---

# Add a CLI driver

Before you start, find out if the CLI is suitable.

```mermaid
flowchart TD
  start[You want to support a new CLI] --> acp{{Does it support ACP?}}
  acp -- Yes --> vendor[Add a vendor in acp/<br/>A few hundred lines]
  acp -- No --> json{{Does it have a stable<br/>interface for programs?}}
  json -- Yes --> own[Write a new driver]
  json -- No --> no[Not suitable yet<br/>Do not parse terminal screens]
```

## What it must be able to do

| Ability | Without it |
| :--- | :--- |
| Exchange structured data over stdin and stdout | It cannot connect |
| Ask before it uses a tool, and wait for the answer | Only Full Control is possible. Better not to add it. |
| Stop the current turn | The Stop button does not work |
| Continue an earlier session | Each restart loses the context |
| Load MCP servers | Agents cannot use the guildhouse and the whiteboard |

Steering, undo, usage and suggestions are optional. If they are missing, declare them as not supported.

## Way 1: ACP

1. Add an entry to `AcpVendor` in `acr-drivers/src/acp/mod.rs`, with the start arguments, the sign-in check and the oldest version.
2. Record the output of the real CLI and put it into `crates/acr-drivers/tests/fixtures/`, with the version in the file name.
3. Compare it with the [ACP specification](https://agentclientprotocol.com/), for example tool names and the formats of plans and usage. Write code only for differences that really exist.

## Way 2: a new driver

1. Make a new module with `AgentDriver` and `DriverSession`. See [CLI drivers](./drivers#the-interface).
2. Put the raw protocol types into `wire.rs` and translate them to `DriverEvent`. Raw types must not leave the driver.
3. Use what is there: the publisher queue with a limit in `transport.rs`, the line reader in `ndjson.rs`, and process trees in `process.rs`.
4. Start from the closest example in `fake.rs` and the other drivers.

## Register it

A new CLI goes through these places. The compiler points out most `match` expressions that you miss:

| Place | What to do |
| :--- | :--- |
| `acr-core/src/domain.rs` | Add a `HarnessKind` |
| `acr-core/src/approval_modes.rs` | The effect of each mode |
| `acr-core/src/setting_specs.rs` | Its settings |
| `acr-core/src/command_registry.rs` | How its slash commands are sorted |
| `acr-core/migrations/` | New built-in presets. Older versions cannot read the new `HarnessKind`, so this is a [breaking step](./storage#add-a-schema-step). |
| `acr-drivers/src/lib.rs` | Add it to the built-in drivers |
| `acr-drivers/src/discovery.rs` | Install locations and program name |
| `packages/shared-types/src/domain.ts` | The same type |
| `apps/web/src/features/harness/harnessModel.ts` | Name, sign-in command, install link |
| `apps/web/src/features/settings/settingsLayout.ts` | Settings page |
| `apps/web/src/ui/primitives/CliLogo.tsx` | Logo |

It does not need its own character. A new CLI can start with an existing one. See [Add a character](./campus#add-a-character).

## Test list

- [ ] State and explanation are correct if it is not installed, signed out or too old
- [ ] Manual asks before file edits and commands
- [ ] After a denial, the agent goes on working
- [ ] Two approvals that arrive together can be answered in any order
- [ ] After a stop, no process is left
- [ ] After the app closes and opens, the session continues
- [ ] In an untrusted repository, its Hooks and MCP servers do not load
- [ ] The guildhouse and whiteboard tools work without approvals
- [ ] A lot of output and very long lines neither block nor disconnect it
- [ ] Playback tests cover a normal turn, an approval, a stop and a subagent
