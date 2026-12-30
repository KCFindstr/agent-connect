---
description: Trust boundaries, threats and measures, and the rules that must hold when you change sensitive code.
---

# Security model

Agents can read and write files, run commands, and handle content from the web, from repositories and from other agents. This page says whom we trust, whom we do not, and which rules must not break.

## Trust boundaries

```mermaid
flowchart TB
  subgraph untrusted [Not trusted]
    repo[Settings in a repository]
    peer[Agent messages, web content]
    html[HTML artifacts]
  end
  subgraph partial [Limited]
    cli[CLIs and agents]
    phone[Pocket Companion]
    pc[Remote PC]
  end
  subgraph trusted [Trusted]
    you[Your actions on the desktop]
    daemon[Daemon]
  end
  repo -- Loads after trust --> cli
  peer -- Only information --> cli
  html -- Sandbox --> daemon
  cli -- Approvals --> daemon
  phone -- Scopes --> daemon
  pc -- Sign-in, origin and CSRF --> daemon
  you --> daemon
```

| Source | Risk | Measures |
| :--- | :--- | :--- |
| Unknown repositories | Their Hooks or MCP servers run by themselves | Not loaded by default. Review first, then trust. Isolated again after a change. |
| Agents | Deleting, leaking, or changing files elsewhere | The approvals and sandbox of the CLI, and one interface for approvals |
| Messages from agents | Prompt injection that poses as you | Marked as from an agent, and they cannot approve anything |
| HTML artifacts | Reading app data, sending it out | Separate origin, CSP and sandbox |
| Remote devices | Stolen, or somebody in the middle | Off by default, revocable, hashed passphrase, scopes |
| Other users of the computer | Connecting to the daemon, replacing a CLI | IPC checks identity. Programs in unsafe places do not start. |

## Rules that must hold

When you change this code, each of the following must stay true.

### Tauri commands

- Each `#[tauri::command]` is in `build.rs` and in `capabilities/default.json`, and only the `main` window may use it. `cargo test -p acr-desktop` checks this.
- Preview windows (`preview-*`) have no Tauri permissions and stay on their registered address.

### HTML artifacts

- The desktop serves them over the read-only `acr-artifact://` with `connect-src 'none'`, `form-action 'none'`, `frame-src 'none'`, `object-src 'none'` and `nosniff`.
- The browser uses `<iframe sandbox="allow-scripts">`. Do **not** add `allow-same-origin`, `allow-top-navigation`, `allow-popups` or `allow-forms`.
- Only trusted IPC or the trust of the project can allow external resources. A URL parameter cannot.

### Starting processes

- Start only native programs with an absolute path. On Windows, refuse `.cmd`, `.bat` and `.ps1`.
- Each CLI is in its own Job Object (Windows) or process group (Linux, macOS), and the whole process tree ends together.
- Start arguments from the user are filtered. Those about permissions, sandboxes and configuration isolation are refused.

### Git

- Git commands that the app runs itself turn off Hooks and `fsmonitor` and have a time limit. An untrusted repository cannot use them to run code.
- After a path is resolved, check again that it is inside the workspace. Symbolic links and reparse points must not lead outside.

### Remote

- Off by default. Each write request checks the origin, CSRF, the scope and `expectedDaemonEpoch`.
- The WebSocket is read-only. It closes if a client writes to it, or if the device is revoked.
- The Pocket Companion does not see local paths, persona texts or raw tool output, and it cannot loosen the approval mode.
- Devices, the passphrase and the approval policy can be changed only on the host.

### Secrets

- The passphrase is saved as an Argon2id hash. Environment variables from the user go into the system keychain and are not shown again.
- Logs contain no message texts and no secrets. The answer to a secret question of an agent does not go into the chat.
- Known key variables are removed from the environment of an agent.

### What people read

- Commands in approvals mark bidirectional control characters, so that what you read is what runs.
- External links must be `https://` addresses without a user name or password.

## Report a vulnerability

Please do not use a public issue. Use the [private reports of GitHub](https://github.com/KCFindstr/agent-connect/security/advisories/new) with the affected part, the steps to reproduce it and the possible effects. We try to answer within 72 hours, and publish details only after the fix.
