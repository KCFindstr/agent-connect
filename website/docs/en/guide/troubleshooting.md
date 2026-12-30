---
description: Causes of common problems and what to do, how to collect logs, and how to report a problem.
---

# Troubleshooting

## Do this first

1. Open **Settings → Data** and see if the health shows a problem.
2. Open the settings page of the CLI and select "Check again".
3. Run the CLI directly in a system terminal. If it fails there too, the problem is in the CLI or the account.

## CLIs

### "Not installed", but it is there

The app looks in the official install locations of the CLI and in the `PATH` of the system. Point to the program with "Locate CLI…", or add a folder in the advanced settings.

On Windows, select the native `.exe`. The app does not start `.cmd`, `.bat` and `.ps1` wrappers.

### "Blocked"

Other accounts can write to the folder of the program, or it is in an unusual place. Install the CLI again from the official source, to its default location.

### "Works, newer version"

The CLI is newer than the tested version, but it passed the live checks, and you can use it. If it then behaves strangely, please [report it](#report-a-problem) with the version of the CLI.

### Codex can read but not change files

Codex on Windows needs its sandbox first. Follow the notice on the Codex page of the settings.

### Grok ran a command without a question

This is the default of Grok. Turn on approvals in its own configuration, see [Approvals in Grok](./install#approvals-in-grok).

## Agents

### You sent a message and nothing happens

Look at the queue above the input box. It shows the reason:

| It says | Meaning |
| :--- | :--- |
| Stopped | You stopped the last turn. Select "Send now" to continue. |
| Napping | Wake the agent, or select "Send now" |
| Usage limit reached | Wait for the reset, or use another model |
| Waiting for the CLI to restart | Wait a moment. The app applies new settings. |

An approval can also wait for you. Look for a notice on the portrait.

### The agent writes code, but does not walk, talk or use the whiteboard

The `acr` program is missing in the folder of the app. Install the app again. If you run from the source code, run `pnpm build:sidecar`.

### "This agent is already writing in this workspace"

The last CLI process did not end completely. Wait a few seconds and try again. If it stays, send the agent to nap and wake it, or restart the app.

### The connection broke, or there was an error

The chat shows the error message. In most cases the same session continues when you send the message again. If it comes back often, [collect the logs](#collect-logs) and report it.

### The usage numbers do not change

The numbers come from the CLI and can be late. The app reads them again when you open the settings page of the CLI.

## Interface

### The guildhouse is empty, or WebGL is not supported

Update the graphics driver, and make sure that hardware acceleration is on in the system. On a laptop with two graphics chips, let the app use the dedicated one, or set the graphics to "GPU Saver".

### The computer gets hot or loud

Use lower graphics and a lower frame rate in **Settings → Appearance → Graphics**, and select "Stop drawing" for the time in the background.

### The app still runs after you close the window

By default it stays in the system tray, so that agents can finish their work. To quit, right-click the tray icon and select "Quit", or change the close button in **Settings → This computer**.

## Remote access

| Problem | Check |
| :--- | :--- |
| The phone cannot open the address | Are both devices in the same network, and does the firewall allow port 41732? |
| The page opens but keeps loading | Does the HTTPS proxy pass WebSocket on? |
| The pairing link is invalid or expired | Make a new one. It is valid for 3 minutes by default. |
| You must sign in again and again | Select "Keep me signed in", or make the sign-in time longer |
| No browser notifications | They need an HTTPS address, and your permission in the browser |
| The phone cannot approve a request | See the [remote approval policy](./remote#what-a-phone-can-approve). By default, high risk needs the desktop. |

## Data

### The data was upgraded by a newer version

You installed an older version. Install the newer one again, or [restore a backup](./data#go-back-to-an-older-version).

### The database keeps growing

See in **Settings → Data** which kind has the most records, and keep it for a shorter time. After you quit the app, `acr doctor --checkpoint` merges the WAL file.

## Collect logs

The log is `agent-connect-logs/acr-desktop.log` in the temporary folder of the system. The one before it is `acr-desktop.prev.log`.

For more details, turn on the developer mode in **Settings → Developer**, set the detail to "Debug", and make the problem happen again. "Log" in the activity rail can search, filter and export.

Logs do not contain message texts or secrets, but they can contain file paths. Read them before you send them to somebody.

## Report a problem

Open a new issue at [GitHub Issues](https://github.com/KCFindstr/agent-connect/issues) with:

- What you did, what you expected, and what happened
- The version of the app and the system. "Copy build info" is in **Settings → About**.
- The CLI and its version
- Screenshots, and the related log
