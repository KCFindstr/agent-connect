import type { PromptAttachment, WhiteboardArtifact, WhiteboardSnapshot } from "@acr/shared-types";

import { useGuildStore } from "../../stores";
import type { RichMenuActionId, RichMenuCapabilities, RichMenuTarget } from "./richMenu";
import { canOpenPromptAttachmentExternally, menuDownload, resolveMenuArtifact, richMenuActions, richMenuCapabilitiesFor } from "./richMenu";
import { loadedFullPath } from "./workspacePathActions";

function assert(cond: unknown, msg: string): asserts cond {
  if (!cond) throw new Error(`richMenu.test.ts assertion failed: ${msg}`);
}

function same(actual: readonly RichMenuActionId[], expected: readonly RichMenuActionId[], msg: string): void {
  assert(actual.join(",") === expected.join(","), `${msg}: expected [${expected.join(", ")}], got [${actual.join(", ")}]`);
}

/** Desktop app: workbench, OS open, path resolution, preview reads and attachment open. */
const DESKTOP: RichMenuCapabilities = {
  workbench: true,
  previews: true,
  nativeOpen: true,
  resolvePath: true,
  workspaceFileRead: true,
  artifactPreview: true,
  attachmentOpen: true,
};
/** Remote Companion with a Remote PC file grant: reads (and resolves) paths but never reaches the host OS. */
const REMOTE: RichMenuCapabilities = {
  workbench: true,
  previews: true,
  nativeOpen: false,
  resolvePath: true,
  workspaceFileRead: true,
  artifactPreview: true,
  attachmentOpen: false,
};
/** Phone companion or bare host: nothing beyond copying. */
const BARE: RichMenuCapabilities = {
  workbench: false,
  previews: false,
  nativeOpen: false,
  resolvePath: false,
  workspaceFileRead: false,
  artifactPreview: false,
  attachmentOpen: false,
};

function artifact(provenance: WhiteboardArtifact["provenance"], relPath: string): WhiteboardArtifact {
  return {
    artifactId: "art-1",
    projectId: "pod-alpha",
    title: "Report",
    sha256: "b".repeat(64),
    byteSize: 64,
    mimeType: "text/markdown",
    ...(provenance ? { provenance } : {}),
    sourceBranch: null,
    sourceCommitSha: null,
    sourceRelPath: relPath,
    pinnedBySeatId: null,
    createdAt: "2026-12-07T00:00:00.000Z",
  };
}

const ATTACHMENT: PromptAttachment = {
  attachmentId: "att-1",
  name: "notes.pdf",
  mime: "application/pdf",
  kind: "pdf",
  sizeBytes: 100,
  width: null,
  height: null,
  available: true,
  createdAt: "2026-12-07T00:00:00.000Z",
};

export function runRichMenuTests(): { passed: number } {
  let passed = 0;

  // An artifact menu acts on its own project's board, never on another project's artifact with the same id.
  {
    const before = useGuildStore.getState().whiteboardsByProject;
    const board = { projectId: "pod-alpha", artifacts: [artifact(undefined, "report.md")] } as unknown as WhiteboardSnapshot;
    useGuildStore.setState({ whiteboardsByProject: { "pod-alpha": board } });
    assert(resolveMenuArtifact({ kind: "artifact", artifactId: "art-1", projectId: "pod-alpha" })?.projectId === "pod-alpha", "own project");
    assert(resolveMenuArtifact({ kind: "artifact", artifactId: "art-1", projectId: "pod-beta" }) === undefined, "another project's board stays out");
    assert(resolveMenuArtifact({ kind: "artifact", artifactId: "art-1" })?.projectId === "pod-alpha", "without a project any loaded board counts");
    useGuildStore.setState({ whiteboardsByProject: before });
    passed += 1;
  }

  // 1. Workspace files: desktop gets everything; the Remote Companion never reaches the host OS.
  {
    const file: RichMenuTarget = { kind: "file", path: "docs/guide.md", projectId: "pod-alpha", seatId: "seat-a" };
    same(richMenuActions(file, DESKTOP), ["openPreview", "openDefaultApp", "revealInExplorer", "download", "copyPath", "copyRelativePath"], "desktop file");
    same(richMenuActions(file, REMOTE), ["openPreview", "download", "copyPath", "copyRelativePath"], "remote file");
    same(richMenuActions(file, BARE), ["copyRelativePath"], "bare host file");
    same(richMenuActions(file, DESKTOP, { omit: ["openPreview"] }), ["openDefaultApp", "revealInExplorer", "download", "copyPath", "copyRelativePath"], "pane menu omits the preview it already shows");
    passed += 1;
  }

  // 2. Runnable scripts and executables never offer the default app.
  {
    for (const path of ["tools/run.js", "build.mjs", "x.cjs", "setup.py", "a.rb", "b.php", "c.lua", "d.ps1", "e.bat", "f.exe", "g.sh", "h.lnk", "i.jar", "j.hta"]) {
      const actions = richMenuActions({ kind: "file", path, projectId: "pod-alpha" }, DESKTOP);
      assert(!actions.includes("openDefaultApp"), `${path} must not open with the default app`);
      assert(actions.includes("revealInExplorer") && actions.includes("download"), `${path} can still be revealed and downloaded`);
    }
    passed += 1;
  }

  // 3. Folders: no preview or default app; file manager and terminal on the desktop only.
  {
    const folder: RichMenuTarget = { kind: "file", path: "src/features", projectId: "pod-alpha", directory: true };
    same(richMenuActions(folder, DESKTOP), ["revealInExplorer", "openInTerminal", "copyPath", "copyRelativePath"], "desktop folder");
    same(richMenuActions(folder, REMOTE), ["copyPath", "copyRelativePath"], "remote folder");
    passed += 1;
  }

  // 4. Absolute local paths have no relative form; a path without a project cannot reach the OS.
  {
    const absolute: RichMenuTarget = { kind: "file", path: "C:/Temp/out.txt", projectId: "pod-alpha" };
    same(richMenuActions(absolute, DESKTOP), ["openPreview", "openDefaultApp", "revealInExplorer", "download", "copyPath"], "absolute desktop path");
    same(richMenuActions(absolute, BARE), ["copyPath"], "absolute path is copied as written");
    const unscoped: RichMenuTarget = { kind: "file", path: "docs/guide.md" };
    same(richMenuActions(unscoped, DESKTOP), ["openPreview", "copyRelativePath"], "no project, no OS or full path");
    passed += 1;
  }

  // 5. Artifacts: repository files map to the workspace; generated ones only live in the blob store.
  {
    const target: RichMenuTarget = { kind: "artifact", artifactId: "art-1", projectId: "pod-alpha" };
    const repo = artifact({ kind: "repository", branch: "main", commitSha: "abc", relPath: "docs/report.md" }, "docs/report.md");
    same(
      richMenuActions(target, DESKTOP, { artifact: repo }),
      ["openPreview", "openDefaultApp", "revealInExplorer", "download", "copyPath", "copyRelativePath", "mentionInChat"],
      "desktop repository artifact",
    );
    same(richMenuActions(target, REMOTE, { artifact: repo }), ["openPreview", "download", "copyPath", "copyRelativePath", "mentionInChat"], "remote repository artifact");
    const generated = artifact({ kind: "generated", producer: "guild", relPath: "out/report.md" }, "out/report.md");
    same(richMenuActions(target, DESKTOP, { artifact: generated }), ["openPreview", "download", "copyRelativePath", "mentionInChat"], "generated artifact stays in the app");
    const script = artifact({ kind: "repository", branch: "main", commitSha: "abc", relPath: "scripts/deploy.ps1" }, "scripts/deploy.ps1");
    assert(!richMenuActions(target, DESKTOP, { artifact: script }).includes("openDefaultApp"), "script artifacts never open with the default app");
    same(richMenuActions(target, DESKTOP), ["openPreview", "download"], "an artifact whose board is not loaded still previews and downloads");
    same(richMenuActions(target, BARE, { artifact: repo }), ["copyRelativePath"], "bare host artifact");
    passed += 1;
  }

  // 6. Attachments and links.
  {
    const attachment: RichMenuTarget = { kind: "attachment", attachment: ATTACHMENT, previewable: false };
    same(richMenuActions(attachment, DESKTOP), ["openDefaultApp", "download"], "pdf attachment opens with the OS");
    same(richMenuActions({ ...attachment, previewable: true }, DESKTOP), ["openPreview", "openDefaultApp", "download"], "previewable attachment");
    same(richMenuActions({ ...attachment, previewable: true }, REMOTE), ["openPreview", "download"], "remote attachment");
    same(richMenuActions(attachment, BARE), ["download"], "an attachment downloads on every device");
    same(richMenuActions({ kind: "attachment", attachment: { ...ATTACHMENT, available: false }, previewable: true }, DESKTOP), [], "gone attachment offers nothing");
    same(richMenuActions({ kind: "external", url: "https://example.com" }, BARE), ["openLink", "copyLink"], "links everywhere");
    passed += 1;
  }

  // What a menu downloads: the seat's own copy of a file, the version on show, and nothing for a folder.
  {
    const what = (target: RichMenuTarget, held?: WhiteboardArtifact): string => JSON.stringify(menuDownload(target, held));
    assert(
      what({ kind: "file", path: "out/clip.mp4", projectId: "pod-alpha", seatId: "seat-a" }) ===
        JSON.stringify({ file: { kind: "file", projectId: "pod-alpha", seatId: "seat-a", path: "out/clip.mp4" }, name: "clip.mp4" }),
      "workspace file",
    );
    assert(what({ kind: "file", path: "C:\\Temp\\out.zip", projectId: "pod-alpha" }).includes('"name":"out.zip"'), "a Windows path is named by its last part");
    assert(what({ kind: "file", path: "src", projectId: "pod-alpha", directory: true }) === "null", "folder");
    assert(what({ kind: "file", path: "src/a.ts" }) === "null", "a file without a project");
    const target: RichMenuTarget = { kind: "artifact", artifactId: "art-1", projectId: "pod-alpha", version: 2 };
    assert(
      what(target, artifact(undefined, "out/report.md")) ===
        JSON.stringify({ file: { kind: "artifact", projectId: "pod-alpha", artifactId: "art-1", version: 2 }, name: "Report" }),
      "the version on show",
    );
    assert(what({ kind: "artifact", artifactId: "art-1" }) === "null", "an artifact whose project is not known");
    passed += 1;
  }

  // 7. Host capability builder excludes demo mode from attachmentOpen and gates previews on transport read capabilities.
  {
    const demoCaps = richMenuCapabilitiesFor({
      workbenchHosted: true,
      pocketHosted: false,
      transportMode: "demo",
      capabilities: { workspacePathActions: false, workspaceFileRead: true, artifactPreview: true, desktopAuthority: true },
    });
    assert(!demoCaps.attachmentOpen, "demo mode disables attachmentOpen");
    assert(!canOpenPromptAttachmentExternally("demo", true), "canOpenPromptAttachmentExternally returns false in demo mode");
    same(
      richMenuActions({ kind: "attachment", attachment: ATTACHMENT, previewable: true }, demoCaps),
      ["openPreview", "download"],
      "demo mode attachment menu hides Open with default app",
    );
    same(
      richMenuActions({ kind: "attachment", attachment: ATTACHMENT, previewable: false }, demoCaps),
      ["download"],
      "demo mode non-previewable attachment offers no unsupported default-app open",
    );

    const desktopCaps = richMenuCapabilitiesFor({
      workbenchHosted: true,
      pocketHosted: false,
      transportMode: "tauri",
      capabilities: { workspacePathActions: true, workspaceFileRead: true, artifactPreview: true, desktopAuthority: true },
    });
    assert(desktopCaps.attachmentOpen && desktopCaps.workspaceFileRead && desktopCaps.artifactPreview, "desktop tauri mode enables attachmentOpen and previews");

    const remotePcCaps = richMenuCapabilitiesFor({
      workbenchHosted: true,
      pocketHosted: false,
      transportMode: "companion",
      capabilities: { workspacePathActions: false, workspaceFileRead: true, artifactPreview: true, desktopAuthority: true },
    });
    assert(remotePcCaps.attachmentOpen, "Remote PC companion with desktopAuthority enables attachmentOpen");

    // Companion session without workspaceFileRead / artifactPreview never offers Open Preview even when workbench is hosted.
    const restrictedCompanionCaps = richMenuCapabilitiesFor({
      workbenchHosted: true,
      pocketHosted: false,
      transportMode: "companion",
      capabilities: { workspacePathActions: false, workspaceFileRead: false, artifactPreview: false, desktopAuthority: false },
    });
    assert(!restrictedCompanionCaps.attachmentOpen && !restrictedCompanionCaps.workspaceFileRead && !restrictedCompanionCaps.artifactPreview, "restricted Companion disables attachmentOpen and preview reads");
    same(
      richMenuActions({ kind: "file", path: "docs/guide.md", projectId: "pod-alpha" }, restrictedCompanionCaps),
      ["copyRelativePath"],
      "Companion without workspaceFileRead hides file Open Preview",
    );
    // The phone shell shows previews in its viewer sheet, but has no workbench conversation to mention into.
    const phoneCaps = richMenuCapabilitiesFor({
      workbenchHosted: false,
      pocketHosted: true,
      transportMode: "companion",
      capabilities: { workspacePathActions: false, workspaceFileRead: true, artifactPreview: true, desktopAuthority: true },
    });
    same(
      richMenuActions({ kind: "file", path: "docs/guide.md", projectId: "pod-alpha" }, phoneCaps),
      ["openPreview", "download", "copyPath", "copyRelativePath"],
      "phone file preview",
    );
    const repo = artifact({ kind: "repository", branch: "main", commitSha: "abc", relPath: "docs/report.md" }, "docs/report.md");
    same(
      richMenuActions({ kind: "artifact", artifactId: "art-1", projectId: "pod-alpha" }, phoneCaps, { artifact: repo }),
      ["openPreview", "download", "copyPath", "copyRelativePath"],
      "phone artifact preview",
    );
    same(
      richMenuActions({ kind: "artifact", artifactId: "art-1", projectId: "pod-alpha" }, restrictedCompanionCaps, { artifact: repo }),
      ["copyRelativePath", "mentionInChat"],
      "Companion without artifactPreview hides artifact Open Preview",
    );
    passed += 1;
  }

  // Full paths come from the loaded snapshot, so copying them needs no connection.
  {
    const world = (repoPath: string | null, displayPath: string | null) => ({
      projects: [{ id: "pod-alpha", repoPath }],
      seats: [{ seatId: "seat-1", projectId: "pod-alpha" }],
      runtimes: [{ seatId: "seat-1", workspace: { kind: "worktree", displayPath, branch: null } }],
    }) as unknown as Parameters<typeof loadedFullPath>[1];
    const win = world("D:\\Work\\app", "D:\\trees\\one\\");
    const posix = world("/home/dev/app", null);
    const path = (relPath: string, seatId?: string, projectId = "pod-alpha") => ({ projectId, relPath, ...(seatId ? { seatId } : {}) });
    const cases: [string, string | null, string | null][] = [
      ["project file", loadedFullPath(path("src/a.ts"), win), "D:\\Work\\app\\src\\a.ts"],
      ["seat file in its Worktree", loadedFullPath(path("./src/a.ts", "seat-1"), win), "D:\\trees\\one\\src\\a.ts"],
      ["workspace folder", loadedFullPath(path("."), win), "D:\\Work\\app"],
      ["POSIX file name with a backslash", loadedFullPath(path("a\\b.txt"), posix), "/home/dev/app/a\\b.txt"],
      ["absolute path as written", loadedFullPath(path("C:/other/b.txt"), null), "C:/other/b.txt"],
      ["path that leaves the folder", loadedFullPath(path("../b.txt"), win), null],
      ["folder the page does not know", loadedFullPath(path("a.ts", "seat-1"), posix), null],
      ["seat of another project", loadedFullPath(path("a.ts", "seat-1", "pod-beta"), win), null],
      ["no snapshot", loadedFullPath(path("a.ts"), null), null],
    ];
    for (const [name, actual, expected] of cases) assert(actual === expected, `${name}: expected ${expected}, got ${actual}`);
    passed += 1;
  }

  return { passed };
}
