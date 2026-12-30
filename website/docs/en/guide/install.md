---
description: Download the installer, sign in to a coding CLI, complete the setup, and read the state of each CLI.
---

# Install and set up

You need an x64 computer with Windows or Linux, and at least one coding CLI that is signed in.

## 1. Install a coding CLI

One is enough to start. You can add the others later.

| CLI | Official guide | Sign-in command | Tested version | Oldest version |
| :--- | :--- | :--- | :--- | :--- |
| Claude Code | [code.claude.com](https://code.claude.com/docs) | `claude auth login` | 2.1.346 | 2.1.340 |
| Codex | [openai/codex](https://github.com/openai/codex) | `codex login` | 0.180.0-alpha.5.1 | 0.167.0 |
| Antigravity | [antigravity.google](https://www.antigravity.google/docs) | `agy acp --login` | 1.6.3 | 1.5.26 |
| Grok | The `grok` CLI from xAI | `grok login --oauth` | 1.0.116 | 1.0.0 |

You can also sign in during the setup: select "Sign in" on the card of the CLI, and the browser opens the sign-in page.

::: tip Where is DeepSeek?
DeepSeek is a look and a set of personas that any agent can use. There is no CLI driver for DeepSeek at this time. A different look does not change the CLI or the model of the agent.
:::

## 2. Install Agent Connect

Download the package for your system from [GitHub Releases](https://github.com/KCFindstr/agent-connect/releases):

| System | File | Notes |
| :--- | :--- | :--- |
| Windows x64 | `.exe` | An installer. If SmartScreen shows a notice at the first start, select "More info" and then "Run anyway". The installer has no paid system code-signing certificate at this time. |
| Linux x64 | `.AppImage` | No installation. Make it executable and run it. |
| Linux x64 | `.deb`, `.rpm` | Install it with the package manager of your system. |

Each release has a `SHA256SUMS.txt` that you can use to check the files. After that, the app checks for updates and verifies their signatures itself. See [Updates](./data#update-the-app).

## 3. Complete the setup

The first start opens "Set up your guildhouse". You can skip each step, or select "Finish later".

| Step | What you do |
| :--- | :--- |
| Welcome | Select the language and the guild theme. |
| Your CLIs | See what was found, sign in, or point to the program yourself. |
| Project | Enter a name and select the folder where the agents work. |
| Agents | Select who works on the project, with which model and thinking level. |
| Personas | Select how the agents talk, or turn personas off. |
| Safety | Check the configuration in the folder, and decide what may run on its own. |
| Test prompt | Send a greeting to an agent, to make sure that everything works. |
| Move in | See the summary and enter the guildhouse. |

To do it again, open **Settings → About** and select "Run setup".

## Read the state of a CLI

Each CLI has its own page in the settings, with its state at the top:

| State | Meaning | What to do |
| :--- | :--- | :--- |
| Ready | Signed in, and the version is tested | Use it |
| Works, newer version | Newer than the tested version, but it passed the live checks | You can use it |
| Signed out | The program works, but there is no account | Select "Sign in" |
| Older version | Below the oldest version | Update the CLI, then select "Check again" |
| Not answering | It starts, but the answers are not as expected | Try it in a terminal, or update it |
| Blocked | The place of the program is not safe, for example because another account can replace it | Install it again from the official source |
| Not installed | The program was not found | Install it, or select "Locate CLI…" |

## Extra steps for some CLIs

### Codex on Windows

If the Windows sandbox of Codex is not set up, Codex can only read files and cannot change them. Follow the notice on the Codex page of the settings to set up the sandbox, then check again.

### Approvals in Grok

By default, Grok runs its tools without a question. To let it ask you first, turn on approvals in `~/.grok/config.toml`:

```toml
[features]
support_permission = true
```

Also make sure that in the same file `permission_mode` is not `auto`, `bypassPermissions` or `dontAsk`, and that `always_approve` is not `true`.

### Third-party APIs

If you already connected a third-party API with environment variables or in the Codex configuration, the Claude Code and Codex agents use it as usual. The key of the provider is not passed on to the commands that an agent runs.

## Update from an older version

Install the new version over the old one. Your data stays. If the first start must convert the database, the app first saves a backup next to it.

::: danger Update from 0.1.0-rc.1
Install over the old version. Do **not** select "Delete the application data" in the old uninstaller. Otherwise you can lose project files in the default data folder.
:::
