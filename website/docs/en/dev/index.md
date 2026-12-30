---
description: Prepare the tools, run the desktop app or the browser demo on your computer, and find the common commands.
---

# Development setup

Agent Connect has three parts: a Rust daemon, a Tauri desktop shell, and a front end in React and Three.js. You need to run only the part that you change.

## Get the tools

| Tool | Version | Notes |
| :--- | :--- | :--- |
| Rust | stable | Install it with `rustup` |
| Node.js | 22 or newer | |
| pnpm | 12 (`packageManager` says 12.14.0) | You can use `corepack enable` |
| A coding CLI | Any one, signed in | Not needed for interface work |

Then install what Tauri v2 needs on your system:

::: code-group

```text [Windows]
Visual Studio C++ Build Tools (MSVC)
WebView2 Runtime (usually part of Windows 10 and 11)
```

```bash [Debian / Ubuntu]
sudo apt-get install -y build-essential pkg-config \
  libwebkit2gtk-4.1-dev libjavascriptcoregtk-4.1-dev \
  libayatana-appindicator3-dev libgtk-3-dev libsoup-3.0-dev \
  librsvg2-dev libssl-dev libxdo-dev libdbus-1-dev
```

```bash [macOS]
xcode-select --install
```

:::

There are no regular tests on macOS at this time. Reports are welcome.

## Get the code and run it

```bash
git clone https://github.com/KCFindstr/agent-connect.git
cd agent-connect
pnpm install
pnpm dev
```

`pnpm dev` does three things:

1. It starts the front-end server at `http://localhost:1420`.
2. It compiles the `acr` command and the desktop app.
3. It starts the desktop app.

Front-end changes show as soon as you save. After a change in Rust, stop it and run it again.

::: tip Keep your own data out of it
Set `ACR_DATA_DIR` to a temporary folder before `pnpm dev`, and you get a completely new guild.
:::

## Interface work only

```bash
pnpm dev:web
```

Open `http://localhost:1420` in a browser to get the **demo sandbox**. It needs no Rust and starts no CLI. It has sample projects, agents, approvals, diffs and artifacts. The code of the demo is in `apps/web/src/services/demo/`.

## Common commands

| Command | What it does |
| :--- | :--- |
| `pnpm dev` | The full desktop app |
| `pnpm dev:web` | The demo sandbox in the browser |
| `pnpm typecheck` | Type check of all TypeScript packages |
| `pnpm test:web` | Front-end tests and text checks |
| `pnpm build:web` | Builds the front end into `apps/web/dist` |
| `pnpm build:sidecar` | Compiles `acr` and puts it where the package needs it |
| `pnpm package:desktop` | Builds the installers |
| `cargo check --workspace --tests` | Checks all Rust code |
| `cargo run -p acr-cli -- doctor` | Runs `acr` from the source code |

## Find the right place

| You want to change | Start here |
| :--- | :--- |
| The structure as a whole | [System overview](./architecture) |
| How prompts are sent, queued and recovered | [The path of a message](./turn) |
| The behavior of a CLI | [CLI drivers](./drivers) |
| A new CLI | [Add a CLI driver](./new-driver) |
| The tools that agents have | [Room tools and local IPC](./mcp) |
| The interface | [Front end](./frontend) |
| Furniture, characters and rendering | [3D Guildhouse engine](./campus) |
| The database | [Database and schema steps](./storage) |

## Send a change

1. Open an issue first, or write in an existing one. This matters most for larger changes.
2. Make a branch from `main`.
3. Follow the [code and wording rules](./conventions), and add tests.
4. Run the [checks for your change](./testing), then open a pull request.

The code has the MIT license. The art has the CC BY-NC-SA 4.0 license. Read `NOTICE.md` in the repository before you change it.
