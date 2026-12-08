import { createInitialWorkbenchState } from "./workbenchReducer";
import { openRichTarget } from "./openRichTarget";
import { useGuildStore, useUiStore } from "../../stores";

function assert(cond: unknown, msg: string): asserts cond {
  if (!cond) throw new Error(`openRichTarget.test.ts assertion failed: ${msg}`);
}

export async function runOpenRichTargetTests(): Promise<{ passed: number }> {
  let passed = 0;

  const prevWorkbench = useUiStore.getState().workbench;
  const prevBoards = useGuildStore.getState().whiteboardsByProject;
  const prevSnapshot = useGuildStore.getState().snapshot;
  const prevTransport = useGuildStore.getState().transportMode;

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
  } finally {
    useUiStore.setState({ workbench: prevWorkbench });
    useGuildStore.setState({ whiteboardsByProject: prevBoards, snapshot: prevSnapshot, transportMode: prevTransport });
  }

  return { passed };
}
