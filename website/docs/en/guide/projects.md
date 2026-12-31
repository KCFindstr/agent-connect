---
description: Create a project, the six tabs of its settings, and the difference between a shared folder and separate Worktrees.
---

# Projects and workspaces

A project is a folder and the agents that work in it. Each project has a carpet in its own color in the guildhouse, and its desks stand on that carpet.

## Create a project

1. Select **Project Showcase** at the top right, then "New Project". The app starts Build Mode.
2. Drag out a carpet on an empty spot.
3. Enter a name, select the repository folder, an accent color and a shape, and select "Found Project Pod".
4. Follow the steps to [review and trust the folder](./approvals#trust-a-folder), then [add an agent](./agents#add-an-agent).

The folder can be a Git repository or a normal folder. A project without a folder gets a private one that only the current user can open, below `~/.agent-connect/workspaces/`.

## Project Showcase

The Project Showcase lists all projects. Open one to see six tabs:

| Tab | Content |
| :--- | :--- |
| Overview | Name, color and shape, links to Project Talk and the whiteboard, usage |
| Workspace & Git | Repository folder, Git state, Worktrees on or off, clean-up |
| Permissions & Guardrails | Trust, configuration review, the default approval mode and guildhouse autonomy of the project |
| Collaboration & Automation | Collaboration mode, Chief of Staff, agents that wake each other, project instructions |
| Models & Harnesses | The starting model of each CLI, and the agents at their desks |
| Danger Zone | Shelve the project |

### Project instructions

The project instructions in "Collaboration & Automation" go to each agent of the project, up to 8,192 bytes. Use them for the rules of the project, for example "Run `pnpm test` before you commit" or "Write commit messages in English". Each CLI still reads `CLAUDE.md` and `AGENTS.md` in the repository itself.

### Shelve and restore

Put a project that you do not need now into the **Project Storage**. It leaves the guildhouse and its agents are not woken, but conversations and settings stay. To get it back, lay a carpet in Build Mode and choose to restore it.

## Where agents work

By default, all agents share the project folder, and you see their changes in your editor at once. If several agents must change many files at the same time, use separate Git Worktrees.

```mermaid
flowchart TD
  q1{{Is it a Git repository?}} -- No --> shared[Shared folder]
  q1 -- Yes --> q2{{Will several agents<br/>change code at once?}}
  q2 -- No --> shared
  q2 -- Yes --> q3{{Will they touch<br/>the same files?}}
  q3 -- Not likely --> shared
  q3 -- Likely --> wt[Use Worktrees]
```

| | Shared folder (default) | Separate Worktrees |
| :--- | :--- | :--- |
| Where changes appear | Your project folder | The first agent works in the main folder. Each other agent has its own folder and branch. |
| Effect on each other | They can change the same file | Separate, and merged at the end |
| Dependencies and build output | Shared | Each Worktree has its own |
| Good for | One agent, or a few with clear roles | Several features that have nothing to do with each other |

### Turn on Worktrees

Turn on "Use worktrees" in "Workspace & Git". There you can also set the base branch and the branch prefix (`acr/` by default). Worktrees are in `~/.agent-connect/worktrees/` by default, 16 per project at most.

- The repository needs at least one commit. Otherwise the other agents show the reason, and the app does not silently use the shared folder.
- When you turn the switch off, the existing Worktrees stay.
- LFS downloads and submodules are off by default. You can turn them on in **Settings → Code and changes**. They apply only to trusted projects.

### Clean up Worktrees

"Prune clean worktrees" removes the folders that are idle and have no changes. Their branches stay in the repository.

- If there are uncommitted changes, or commits that are nowhere else, you must confirm again.
- A Worktree in use can be removed only after the turn ends.
- To do this automatically, turn on "Clean up worktrees when retiring companions".

## Change the repository folder

You can select another folder in "Workspace & Git". The trust is then reset and you must review the folder again. The folder is on the host computer, so the Pocket Companion does not show its path.
