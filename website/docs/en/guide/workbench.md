---
description: Tabs and columns of the workbench, the file and code viewer, and previews, versions and safety limits of artifacts.
---

# Workbench and artifacts

The workbench is the panel with tabs on the right side of the guildhouse. Conversations, the whiteboard, code changes, files and artifacts open here.

![Code review in the workbench](../../../src/assets/shots/workbench-review-en.webp)

## Open and arrange

Press <kbd>Ctrl</kbd>+<kbd>B</kbd> to show or hide the workbench, and drag its left edge to change the width. The **activity rail** at the far right opens:

> Chat, Project Talk, Whiteboard, Artifacts, Project Changes, Activity, Companion Roster

The same rail has "Split Right" and "Expand Full-Screen". In full screen you can have up to 4 columns, for example the chat on the left, a diff in the middle and the whiteboard on the right.

| You want to | How |
| :--- | :--- |
| Move a tab to another column | Drag the tab |
| Pin, duplicate, split, close others | Right-click the tab, or press and hold on a touchscreen |
| Make one column larger | "Maximize Group" in the menu of a tab |
| Go back to the previous tab | Close the current tab. The one you looked at last comes back. |

Each tab remembers its scroll position.

## Read files and code

A file link in a reply, a file in the list of changes, and an `@` reference all open the viewer.

- Code has highlighting, search, line wrap and copy.
- Markdown can show as formatted text or as source.
- You can zoom an image, and mark an area to comment on it.
- You can comment on each line and send all comments to an agent together. See [Write comments](./changes#write-comments).
- Right-click a file to copy its path, open it in the editor, show it in its folder, or open it with the default app. Programs and scripts cannot be started this way.
- **Download** is in the `⋯` menu and the right-click menu of every file, artifact and attachment.

Files outside the workspace and media from the web load only after you select them.

By default you can preview files of up to 8 MB and download files of up to 128 MB. Both limits are in **Settings → Data** and go up to 128 MB and 4 GB. You can still download a file that is too large to preview.

## Artifacts

An artifact is a result that an agent pinned: a report, a plan, a chart, a web page or any file. It is separate from Git and does not clutter the repository.

![Preview of an artifact](../../../src/assets/shots/artifact-preview-en.webp)

- An agent can save a new version of an artifact, and the link stays the same. You can change between versions in the viewer.
- Pinned artifacts show on the whiteboard. After you unpin one, it still exists. Type `#` in the input box to find it.
- The default limit for one artifact is 10 MB.
- You can also upload a file as an artifact of a whiteboard task.

### Charts directly in a reply

With an `html-artifact` code block, an agent can draw a chart or a small widget in its reply. It uses the colors and fonts of the current theme. Hover over it to open it in its own tab, or to pin it to the whiteboard.

### Limits of HTML artifacts

HTML artifacts run in an isolated environment, so that even content that you cannot trust does not reach your data:

| | Allowed? |
| :--- | :--- |
| Run its own scripts | Yes |
| Read images and styles in the same folder | Yes, inside the workspace |
| Load external resources over HTTPS | Blocked by default. Possible if the project is trusted or you allow it. |
| Send network requests, submit forms, embed other pages | No |
| Reach the app itself or your sign-in | No |
