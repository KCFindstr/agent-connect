import type { CampusSnapshot } from "@acr/shared-types";
import { createInitialWorkbenchState } from "./workbenchReducer";
import { openRichTarget } from "./openRichTarget";
import { useGuildStore, useUiStore } from "../../stores";
import { usePocketStore } from "../companion/pocketStore";
import { NO_TRANSPORT_CAPABILITIES } from "../../services/capabilities";
import type { WorkspacePathTarget } from "../shared/workspacePathActions";
import { workspacePathCache } from "../shared/workspacePathCache";

function assert(cond: unknown, msg: string): asserts cond {
  if (!cond) throw new Error(`openRichTarget.test.ts assertion failed: ${msg}`);
}

export async function runOpenRichTargetTests(): Promise<{ passed: number }> {
  let passed = 0;

  const prevWorkbench = useUiStore.getState().workbench;
  const prevMobileTab = useUiStore.getState().mobileTab;
  const prevBoards = useGuildStore.getState().whiteboardsByProject;
  const prevSnapshot = useGuildStore.getState().snapshot;
  const prevTransport = useGuildStore.getState().transportMode;
  const prevCapabilities = useGuildStore.getState().capabilities;

  try {
    useUiStore.setState({ workbench: createInitialWorkbenchState() });
    useGuildStore.setState({
      whiteboardsByProject: {
        "pod-alpha": {
          projectId: "pod-alpha",
          hasPhysicalWhiteboard: true,
          guildPosts: [],
          nativeProjectionPosts: [],
          tasks: [],
          artifacts: [
            {
              artifactId: "art-telemetry",
              projectId: "pod-alpha",
              title: "Telemetry Dashboard",
              sha256: "a".repeat(64),
              byteSize: 128,
              mimeType: "text/html",
              provenance: { kind: "generated", producer: "guild", relPath: "telemetry.html" },
              sourceBranch: null,
              sourceCommitSha: null,
              sourceRelPath: "telemetry.html",
              pinnedBySeatId: null,
              createdAt: "2026-12-07T00:00:00.000Z",
            },
          ],
        },
      },
    });

    // 1. Opening an agent target focuses a pinned seat_chat tab.
    {
      const ok = await openRichTarget({ kind: "agent", seatId: "seat-claude" }, { projectId: "pod-alpha" });
      assert(ok, "agent target accepted");
      const wb = useUiStore.getState().workbench;
      assert(wb.mode === "docked" && wb.groups.length === 1, "workbench opened with 1 group");
      const tab = wb.groups[0]?.tabs[0];
      assert(tab?.kind === "seat_chat" && tab.seatId === "seat-claude" && tab.preview === false, "seat_chat tab opened");
      passed += 1;
    }

    // 2. Opening a file target with openBeside splits into a second group with focusLine.
    {
      const ok = await openRichTarget(
        { kind: "file", relPath: "./src/main.ts", startLine: 42, endLine: 58 },
        { projectId: "pod-alpha", seatId: "seat-claude", openBeside: true },
      );
      assert(ok, "file target accepted");
      const wb = useUiStore.getState().workbench;
      assert(wb.groups.length === 2, "openBeside created second column group");
      const tab = wb.groups[1]?.tabs[0];
      assert(
        tab?.kind === "file" &&
        tab.relPath === "src/main.ts" &&
        tab.focusLine === 42 &&
        tab.focusEndLine === 58 &&
        tab.title === "main.ts" &&
        tab.projectId === "pod-alpha",
        "file tab normalized path, title, focusLine, and focusEndLine",
      );

      // Reopening the same file tab at a different single line updates focusLine and clears stale focusEndLine.
      assert(
        await openRichTarget(
          { kind: "file", relPath: "src/main.ts", startLine: 7 },
          { projectId: "pod-alpha", seatId: "seat-claude" },
        ),
        "reopening file tab at new line accepted",
      );
      const reopenedTab = useUiStore.getState().workbench.groups[1]?.tabs[0];
      assert(
        reopenedTab?.focusLine === 7 && reopenedTab.focusEndLine === undefined && (reopenedTab.focusNonce ?? 0) > (tab?.focusNonce ?? 0),
        "reopened file tab updated focusLine, cleared stale focusEndLine, and bumped focusNonce",
      );

      // Re-clicking the exact same file:line bumps focusNonce again so scrolled views re-center.
      const prevNonce = reopenedTab.focusNonce ?? 0;
      assert(
        await openRichTarget(
          { kind: "file", relPath: "src/main.ts", startLine: 7 },
          { projectId: "pod-alpha", seatId: "seat-claude" },
        ),
        "re-clicking same file:line accepted",
      );
      const refocusedTab = useUiStore.getState().workbench.groups[1]?.tabs[0];
      assert(
        refocusedTab?.focusLine === 7 && (refocusedTab.focusNonce ?? 0) === prevNonce + 1,
        "re-clicking same file:line increments focusNonce",
      );

      const bad = await openRichTarget({ kind: "file", relPath: "../secret.env" }, { projectId: "pod-alpha" });
      assert(bad === false, "traversal file target rejected");

      // Same relPath across different seats or project root must not collide.
      assert(
        await openRichTarget({ kind: "file", relPath: "src/main.ts", startLine: 10 }, { projectId: "pod-alpha", seatId: "seat-gpt" }),
        "second seat file target accepted",
      );
      assert(
        await openRichTarget({ kind: "file", relPath: "src/main.ts", startLine: 1 }, { projectId: "pod-alpha" }),
        "project-root file target accepted",
      );
      const wbAfter = useUiStore.getState().workbench;
      const fileTabs = wbAfter.groups.flatMap((g) => g.tabs).filter((t) => t.kind === "file");
      const uniqueIds = new Set(fileTabs.map((t) => t.id));
      assert(fileTabs.length === 3 && uniqueIds.size === 3, `expected 3 distinct seat/root file tabs, got ${fileTabs.length}`);
      assert(
        fileTabs.some((t) => t.seatId === "seat-claude") &&
        fileTabs.some((t) => t.seatId === "seat-gpt") &&
        fileTabs.some((t) => t.seatId === undefined),
        "each file tab retains its own seatId or root scope",
      );

      // Spaced relative paths from decoded `acr://file/` links open cleanly.
      assert(
        await openRichTarget({ kind: "file", relPath: "docs/my notes.md", startLine: 3 }, { projectId: "pod-alpha" }),
        "spaced file path accepted",
      );
      passed += 1;
    }

    // 3. Opening an artifact target resolves title from whiteboard store and supports openBeside.
    {
      const ok = await openRichTarget(
        { kind: "artifact", artifactId: "art-telemetry" },
        { openBeside: true },
      );
      assert(ok, "artifact target accepted");
      const wb = useUiStore.getState().workbench;
      assert(wb.groups.length === 3, "artifact opened in third group beside active group");
      const tab = wb.groups[2]?.tabs[0];
      assert(
        tab?.kind === "artifact" &&
        tab.artifactId === "art-telemetry" &&
        tab.title === "Telemetry Dashboard" &&
        tab.projectId === "pod-alpha",
        "artifact tab resolved metadata from whiteboard store",
      );
      passed += 1;
    }

    // 4. External target allows https/http/mailto and rejects disallowed schemes.
    {
      const opened: string[] = [];
      const mockOpen = async (url: string): Promise<boolean> => {
        opened.push(url);
        return true;
      };
      assert(await openRichTarget({ kind: "external", url: "https://example.com" }, { openExternal: mockOpen }), "https allowed");
      assert(await openRichTarget({ kind: "external", url: "http://example.com" }, { openExternal: mockOpen }), "http allowed");
      assert(await openRichTarget({ kind: "external", url: "mailto:hi@example.com" }, { openExternal: mockOpen }), "mailto allowed");
      assert(!(await openRichTarget({ kind: "external", url: "javascript:alert(1)" }, { openExternal: mockOpen })), "javascript rejected");
      assert(!(await openRichTarget({ kind: "external", url: "data:text/html,hi" }, { openExternal: mockOpen })), "data rejected");
      assert(!(await openRichTarget({ kind: "external", url: "file:///C:/Windows" }, { openExternal: mockOpen })), "file rejected");
      assert(opened.length === 3, `expected exactly 3 allowed external calls, got ${opened.length}`);
      passed += 1;
    }

    // Absolute file links go to the desktop viewer only.
    {
      const local = { kind: "file" as const, relPath: "C:\\Temp\\my output.txt", startLine: 4 };
      const context = { projectId: "pod-alpha", seatId: "seat-claude" };
      useGuildStore.setState({ transportMode: "companion" });
      assert(!(await openRichTarget(local, context)), "Companion cannot open a host path");
      useGuildStore.setState({ transportMode: "tauri" });
      assert(await openRichTarget(local, context), "desktop can open the referenced file");
      const tabs = useUiStore.getState().workbench.groups.flatMap((group) => group.tabs);
      const tab = tabs.find((item) => item.relPath === "C:/Temp/my output.txt");
      assert(tab?.kind === "file" && tab.focusLine === 4, "absolute path and line reach the file viewer");
      passed += 1;
    }

    // A full path below the project folder is the project's own file, on every host and never a worktree's.
    {
      const pod = { id: "pod-alpha", repoPath: "D:\\Work\\App" };
      useGuildStore.setState({ transportMode: "companion", snapshot: { projects: [pod], seats: [] } as unknown as CampusSnapshot });
      assert(await openRichTarget({ kind: "file", relPath: "D:/Work/App/docs/page.html" }, { projectId: "pod-alpha", seatId: "seat-claude" }), "project file by full path");
      const tabs = useUiStore.getState().workbench.groups.flatMap((group) => group.tabs);
      const tab = tabs.find((item) => item.relPath === "docs/page.html");
      assert(tab?.kind === "file" && tab.seatId === undefined && tab.title === "page.html", "opened relative to the project folder");
      assert(!(await openRichTarget({ kind: "file", relPath: "D:/Other/page.html" }, { projectId: "pod-alpha" })), "a file elsewhere still needs access to the computer");
      useGuildStore.setState({ transportMode: "tauri", snapshot: prevSnapshot });
      passed += 1;
    }

    // Folder links: the desktop app shows them in the OS file manager; the Remote Companion leaves
    // the click alone. Neither opens a (broken) preview tab.
    {
      const fileTabCount = (): number => useUiStore.getState().workbench.groups.flatMap((group) => group.tabs).filter((tab) => tab.kind === "file").length;
      const revealed: WorkspacePathTarget[] = [];
      const probed: string[] = [];
      const revealFolder = async (folder: WorkspacePathTarget): Promise<void> => {
        revealed.push(folder);
      };
      const revealedCount = (): number => revealed.length;
      const probedCount = (): number => probed.length;
      const probeKind = async (_projectId: string, path: string): Promise<"directory" | "file"> => {
        probed.push(path);
        return path === "docs/guides" || path === "assets" ? "directory" : "file";
      };
      const folderOptions = { projectId: "pod-alpha", seatId: "seat-claude", probeKind, revealFolder };

      useGuildStore.setState({
        transportMode: "tauri",
        capabilities: { ...NO_TRANSPORT_CAPABILITIES, workspaceFileRead: true, workspacePathActions: true },
      });
      const before = fileTabCount();
      assert(await openRichTarget({ kind: "file", relPath: "docs/guides/" }, folderOptions), "desktop accepts a folder link");
      assert(
        revealedCount() === 1 && revealed[0]?.relPath === "docs/guides" && revealed[0].projectId === "pod-alpha" && revealed[0].seatId === "seat-claude",
        "desktop reveals the folder itself, scoped to the seat",
      );
      assert(fileTabCount() === before, "a folder never opens a preview tab");

      probed.length = 0;
      assert(await openRichTarget({ kind: "file", relPath: "src/app.ts" }, folderOptions), "file name opens");
      assert(probedCount() === 0, "a name with an extension is never probed");
      assert(fileTabCount() === before + 1 && revealedCount() === 1, "file names open a tab, not the file manager");

      assert(await openRichTarget({ kind: "file", relPath: "Makefile" }, folderOptions), "extensionless file opens");
      assert(probed.includes("Makefile") && fileTabCount() === before + 2, "extensionless names are probed and open as files");

      // A verified folder from the batch path check is known without a probe.
      await workspacePathCache.verifyPaths(
        {
          capabilities: { ...NO_TRANSPORT_CAPABILITIES, workspaceFileRead: true },
          checkWorkspacePaths: async (_projectId, relPaths) => relPaths.map((path) => `${path}/`),
        },
        "pod-alpha",
        ["assets"],
        "seat-claude",
      );
      probed.length = 0;
      assert(await openRichTarget({ kind: "file", relPath: "assets" }, folderOptions), "cached folder accepted");
      assert(probedCount() === 0 && revealedCount() === 2 && revealed[1]?.relPath === "assets", "cached folder kind skips the probe");

      // Remote Companion: no OS access, so a folder click does nothing (no tab, no reveal).
      useGuildStore.setState({
        transportMode: "companion",
        capabilities: { ...NO_TRANSPORT_CAPABILITIES, workspaceFileRead: true, workspacePathActions: false },
      });
      const remoteBefore = fileTabCount();
      assert(!(await openRichTarget({ kind: "file", relPath: "docs/guides" }, folderOptions)), "companion declines a folder link");
      assert(!(await openRichTarget({ kind: "file", relPath: "assets" }, folderOptions)), "companion declines a cached folder");
      assert(revealedCount() === 2 && fileTabCount() === remoteBefore, "companion neither reveals nor opens a tab");
      passed += 1;
    }

    // The phone shell has no workbench: files stack in its viewer sheet and an agent opens that seat's chat.
    {
      const ui = useUiStore.getState();
      const workbenchBefore = ui.workbench;
      const viewers = (): string[] => useUiStore.getState().pocketViewers.map((tab) => tab.relPath ?? tab.artifactId ?? "");
      ui.setMobileTab("squad");
      ui.setPocketHosted(true);
      useGuildStore.setState({ capabilities: { ...NO_TRANSPORT_CAPABILITIES } });
      assert(!(await openRichTarget({ kind: "file", relPath: "docs/guide.md" }, { projectId: "pod-alpha" })) && viewers().length === 0, "a phone without file access opens no viewer");
      useGuildStore.setState({ capabilities: { ...NO_TRANSPORT_CAPABILITIES, workspaceFileRead: true, artifactPreview: true } });
      assert(await openRichTarget({ kind: "file", relPath: "docs/guide.md" }, { projectId: "pod-alpha", seatId: "seat-claude" }), "phone file accepted");
      assert(await openRichTarget({ kind: "artifact", artifactId: "art-telemetry" }, { projectId: "pod-alpha" }), "phone artifact accepted");
      assert(viewers().join() === "docs/guide.md,art-telemetry", "phone viewers stack in the order they opened");
      assert(await openRichTarget({ kind: "file", relPath: "docs/guide.md" }, { projectId: "pod-alpha", seatId: "seat-claude" }), "phone file reopened");
      assert(viewers().join() === "art-telemetry,docs/guide.md", "a file that is open already moves to the top");
      ui.closePocketViewer();
      assert(viewers().join() === "art-telemetry", "Back returns to the file below");
      assert(await openRichTarget({ kind: "agent", seatId: "seat-claude" }, { projectId: "pod-alpha" }), "phone agent accepted");
      const chat = usePocketStore.getState().chatTarget;
      assert(chat?.kind === "seat" && chat.seatId === "seat-claude" && useUiStore.getState().mobileTab === "chat", "phone agent opens the seat's chat");
      assert(viewers().length === 0 && useUiStore.getState().workbench === workbenchBefore, "the chat closes the viewer, and the hidden workbench never changes");
      passed += 1;
    }
  } finally {
    workspacePathCache.clear();
    useUiStore.getState().setPocketHosted(false);
    usePocketStore.setState({ chatTarget: null });
    useUiStore.setState({ workbench: prevWorkbench, mobileTab: prevMobileTab });
    useGuildStore.setState({
      whiteboardsByProject: prevBoards,
      snapshot: prevSnapshot,
      transportMode: prevTransport,
      capabilities: prevCapabilities,
    });
  }

  return { passed };
}
