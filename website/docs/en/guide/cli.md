---
description: Use the acr command to check the installation, export layouts, manage remote access, and run the daemon without a display.
---

# The acr command

`acr` comes with the desktop app and is in its installation folder. Agents use it for the tools of the guildhouse and the whiteboard. You can use it in a terminal for checks and maintenance.

It uses `~/.agent-connect` by default. To use another data folder, set `ACR_DATA_DIR`, or add `--data-dir` to the commands that support it.

## Checks

```bash
acr doctor              # Database, disk space and installed CLIs
acr doctor --json       # The same content for scripts
acr doctor --checkpoint # Merge and shrink the WAL file of the database
```

`--checkpoint` writes to the database. Quit the app from the system tray first.

## Queries

These work while the app runs:

| Command | Output |
| :--- | :--- |
| `acr world status` | The agents in the guildhouse and their state |
| `acr board read --project-id <id>` | The latest whiteboard posts of a project |
| `acr stats summary` | Coins and usage |

## Layout

```bash
acr layout export --out layout.json  # Export the floor and the shared decor
acr layout import layout.json        # Import. You can undo it in the app.
```

## Remote access

| Command | What it does |
| :--- | :--- |
| `acr companion status` | Shows if it is on, and the address |
| `acr companion configure --lan [IP:PORT]` | Saves the settings for the local network. Applies after a restart. |
| `acr companion configure --origin https://…` | Saves the settings for an HTTPS proxy. Applies after a restart. |
| `acr companion configure --disable` | Turns remote access off after a restart |
| `acr companion set-passphrase` | Sets or changes the passphrase |
| `acr companion pair --pocket` | Makes a pairing link for a Pocket Companion |
| `acr companion pair --desktop` | Makes a pairing link for a Remote PC. This is the default. |
| `acr companion devices` | Lists the paired devices |
| `acr companion revoke <id>` | Revokes a device and ends its connection at once |

For `pair`, `--ttl <seconds>` sets how long the link is valid (300 seconds by default), and `--json` writes JSON.

## Without a display

```bash
acr daemon run --companion-lan --web-dist /path/to/apps/web/dist
```

`acr-daemon` is the same daemon as a separate program, with the same arguments:

| Argument | What it does |
| :--- | :--- |
| `--data-dir <folder>` | The data folder |
| `--companion-lan [IP[:PORT]]` | Direct access in the local network. Without an address, the app finds one. |
| `--companion-origin <url>` | Behind your own HTTPS proxy |
| `--companion-bind <address>` | The address to listen on |
| `--companion-disable` | Does not start the remote service |
| `--web-dist <folder>` | The web files, that is `apps/web/dist` |
| `--assets-dir <folder>` | The folder of the art packs |
| `--vault-file` | Keeps secrets in a file in place of the system keychain |

Only one process at a time can open a data folder. If the desktop app runs, a daemon with the same folder refuses to start.

::: info acr mcp serve
The app starts this command by itself to give agents their tools. You do not need to run it. To see how it works, read [Room tools and local IPC](../dev/mcp).
:::
