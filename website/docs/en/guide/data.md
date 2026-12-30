---
description: Where data is, how long it stays, and how to update, back up, go back to an older version and uninstall.
---

# Data, updates and backups

## Where data is

The default data folder is `~/.agent-connect`. On Windows this is `C:\Users\<your user name>\.agent-connect`.

```text
~/.agent-connect/
├── guild.sqlite              Database: chats, tasks, settings, statistics
├── guild.sqlite-wal, -shm    Files of the running database
├── guild.sqlite.bak-v…       Backups that the app made before an update
├── workspaces/               Projects without a folder of their own
├── worktrees/                Git Worktrees for agents
└── window-state.json         Position and size of the window
```

- Your code stays in your own project folders and is not moved here.
- Each CLI keeps its own sign-in. The app makes no copy.
- Environment variables that you entered and the passphrase for remote access are in the keychain of the system. Servers without a keychain use `vault.json`, which only the current user can read and write.
- To use another place, set the environment variable `ACR_DATA_DIR` before you start the app.

**Settings → Data** shows the size of the database, its health, and how many records of each kind there are.

## How long data is kept

| Content | Default |
| :--- | :--- |
| Chats, turns, whiteboard | Forever |
| Tokens and costs | Forever |
| Activity feed | The latest 20,000 entries |
| Account limits over time | 180 days |
| Changes of each agent | The latest 200 turns |
| Attachments | 7 days, 2 GB in total at most |

You can change all of them in **Settings → Data**. The app deletes old content every 24 hours.

## Update the app

When there is a new version, an update notice shows at the top right.

```mermaid
flowchart TB
  check[Check GitHub Releases] --> down[Download the installer]
  down --> verify{{Signature and version correct?}}
  verify -- No --> drop[Throw it away]
  verify -- Yes --> ask[Wait until you select<br/>Restart to update]
  ask --> close[Stop the background service safely] --> install[Install, then start again]
```

- If agents are still working, the app asks you before it installs.
- In **Settings → This computer → Updates** you can turn off the automatic check, change how often it runs, or install when you quit.
- You can also download a version from [GitHub Releases](https://github.com/KCFindstr/agent-connect/releases) and install it over the old one.

## Backups

If an update must change the structure of the database, the app first saves a full copy next to it. The name looks like `guild.sqlite.bak-v10-20261224080000`, with the old version number and the time in UTC. The app keeps the two newest copies and deletes older ones when it starts. To keep one for longer, rename it or copy it to another folder.

To make your own backup, first quit the app completely from the system tray, then copy the whole data folder. If you copy only `guild.sqlite` while the app runs, the latest content can be missing.

## Go back to an older version

Between small versions you can usually go back directly: install the older version, and it opens the data that the newer one used.

After some larger updates, the older version tells you that a newer version upgraded the data, and it changes nothing. Then install the newer version again, or restore a backup:

1. Right-click the icon in the system tray and select "Quit". Closing the window is not enough.
2. Open the data folder.
3. Move `guild.sqlite`, `guild.sqlite-wal` and `guild.sqlite-shm` to another folder. Keep them until you are sure that all is well.
4. Copy the latest `guild.sqlite.bak-v…` and name the copy `guild.sqlite`.
5. Start the older version. If you see the same notice, try an earlier backup.

::: warning
After that, conversations, tasks and settings from the time after the backup are not there.
:::

## Uninstall

The Windows uninstaller asks if you want to delete the application data.

- **Not selected**: only the program is removed. After a new installation, all is as before.
- **Selected**: the default database, backups, settings, attachments and saved remote credentials are deleted. `workspaces/`, `worktrees/` and a data folder of your own stay, because your code can be in them.
