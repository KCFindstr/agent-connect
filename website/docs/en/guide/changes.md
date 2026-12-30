---
description: See changes by turn or as uncommitted work, comment on lines, ask a peer to review, and stage, commit, push or discard.
---

# Changes, review and Git

Code from an agent deserves a look before you merge it. This page shows how to read it, how to comment, and how to commit.

## Two views

| View | Shows | Good for |
| :--- | :--- | :--- |
| By turn | The files that one turn changed | Seeing what the last step did |
| Uncommitted | All changes since the last commit | The final check before you commit |

"Changes & artifacts" of an agent shows the changes of this agent. "Project Changes" in the activity rail shows the whole project, and you can filter by agent. Agents with a Worktree have their own folder, and the switch says which one you see.

![Comments on lines in a diff](../../../src/assets/shots/workbench-review-en.webp)

## The diff viewer

- Side by side or in one column. By default the width decides.
- Expand lines that did not change, or see the whole file.
- Ignore whitespace, and wrap long lines.
- <kbd>F7</kbd> goes to the next change, <kbd>Shift</kbd>+<kbd>F7</kbd> to the previous one, and <kbd>Ctrl</kbd>+<kbd>F</kbd> searches.

## Write comments

1. Select a line number, drag over several lines, or select some text. On an image, drag out a box or click to set a marker.
2. Write the comment. It remembers the line numbers of the old and the new version.
3. Select "Send comments" and choose the agent. The comments go into the draft in its input box, so you can add a sentence before you send it.

If the comments are too long for one message, use "Send first batch".

## Ask a peer to review

```mermaid
flowchart LR
  a[Agent A<br/>writes code] --> diff[Changes of this turn]
  diff -- Ask a peer --> b[Agent B<br/>checks and comments]
  b -- Comments --> a
  a --> you([You<br/>have the last word])
```

On the changes of a turn, select "Ask a peer to review this round" and choose another agent of the same project. When models from different companies check each other, they often find problems that one model alone tends to miss.

You can change the review prompt in **Settings → Code and changes**. The `/review` command of Codex works too.

## Commit

In the "Uncommitted" view:

1. **Stage** the files that you want to commit, or select "Stage all".
2. Write a message and select "Commit".
3. Select "Push" when you need it. A new branch is published first and gets its upstream.

Below you see the latest commits with branches, remotes and tags, and how many commits are not pushed or pulled yet. Select a commit to see its diff.

The branch button changes to another branch, or creates one ("Create & switch").

### Discard changes

| Action | Effect |
| :--- | :--- |
| Discard unstaged changes | Keeps what is staged |
| Discard all changes | Files go back to the last commit, and new files are deleted |

::: danger No way back
Both actions ask you first. Work that was never committed cannot be restored after that.
:::

## Git settings

They are all in **Settings → Code and changes**:

- The default editor and terminal
- If a push includes tags (off by default)
- Where Worktrees go, and if they download LFS files and submodules
- The time limits for Git. Make them longer for large repositories.
- When uncommitted changes refresh

## Continue in another tool

The menu of the workspace folder has "Open in editor", "Open in terminal" and "Show folder". The app works with the files on your disk and a normal Git repository, so you can change to your usual tools at any time.
