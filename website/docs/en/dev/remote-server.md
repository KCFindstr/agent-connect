---
description: Sign-in, scopes, main routes and events of the remote server, and how to debug it on your computer.
---

# Remote server

Remote access is an `axum` server inside the daemon, in `crates/acr-daemon/src/companion.rs`. It provides three things: the static files of the front end, an HTTP interface, and a read-only WebSocket.

## Two ways to listen

| | Local network | HTTPS origin |
| :--- | :--- | :--- |
| Address | `http://<private IPv4>:41732` | The `https://…` that you enter |
| Listens on | The selected network card | Loopback only |
| Encryption | None | From your proxy |

The server accepts only the expected `Host` and `Origin`, so that other websites cannot use the sign-in of the browser.

## Sign-in

```mermaid
sequenceDiagram
  participant b as Browser
  participant s as Remote server
  participant h as You, on the host
  h->>s: Make a pairing link (3 min)
  b->>s: POST /auth/enroll with code or passphrase
  s->>s: Check, add device and session
  s-->>b: HttpOnly cookie + CSRF value + scopes
  b->>s: GET /snapshot
  b->>s: GET /ws
  loop On changes
    s-->>b: Events
  end
  b->>s: POST /operations with CSRF and expectedDaemonEpoch
```

- The database has only the hash of the session number.
- Each write request must pass four checks: origin, CSRF, scope and `expectedDaemonEpoch`.
- When a device is revoked, its WebSocket closes and its session ends at once.

## Scopes

| Scope | For | What it allows |
| :--- | :--- | :--- |
| `companion:read` | Pocket Companion | See the snapshot, chats, changes, usage |
| `companion:write` | Pocket Companion | Send, stop, approve within the policy |
| `companion:desktop` | Remote PC | Most features of the desktop |

Local paths, persona texts and raw tool output are removed before data goes to a Pocket Companion. When you add a field, first decide if a phone may see it.

When a Remote PC reads a file outside the workspace, the server resolves the real path and compares it with a list of sensitive places (app data, credentials of the system and the CLIs, `.env*`, terminal history). It checks again after it opens the file.

## Main routes

They are all below `/api/v1/`.

| Route | What it does |
| :--- | :--- |
| `auth/enroll`, `auth/session`, `auth/logout` | Sign in, renew, sign out |
| `snapshot`, `ws` | The full snapshot and the events after it |
| `operations` | Send a prompt, stop, answer an approval |
| `chat/history`, `history/search` | History and search |
| `seats/{id}/…` | Settings, suggestions and treats of an agent |
| `projects`, `build/…` | Projects and building, only for a Remote PC |
| `btw`, `coins`, `ledgers`, `settings` | Side chats, coins, usage, settings |

Writes use the same daemon methods as the desktop. Only the permission checks at the route differ.

## Events and gaps

The WebSocket only sends. After a lost connection, the front end gets a new snapshot and does not ask for missed events. The server does not have to remember a position for each device, and the front end misses nothing.

The events are defined in `acr-daemon/src/events.rs`. The desktop gets the same ones over `acr://event`.

## Debug on your computer

```bash
pnpm build:web
cargo run -p acr-cli -- daemon run --companion-lan --web-dist apps/web/dist
```

Set a passphrase in another terminal, then open the address from the output:

```bash
cargo run -p acr-cli -- companion set-passphrase
```

While the desktop app runs, use `--data-dir` with another data folder for both commands.
