import type { WorkingTreeChanges, WorkingTreeFile } from "@acr/shared-types";
import { renderToStaticMarkup } from "react-dom/server";

import type { TranslateFn } from "../../i18n";
import { translate } from "../../i18n/translate";
import { buildRichMenuEntries } from "../shared/RichContextMenu";
import { richMenuCapabilitiesFor } from "../shared/richMenu";
import { changedFileMenu } from "./ChangesFileRow";
import { WorkingTreeBody, WorkingTreeScopedSections } from "./ChangesSection";
import type { GuildMenuEntry, GuildMenuItem } from "../../ui";
import type { GitWorkingTreeMenuState } from "./GitActionsBar";
import {
  deferredRequest,
  GitCommitBox,
  GitWorkingTreeHeader,
  gitWorkingTreeMenuItems,
  hasConflictedUnstaged,
  pendingDiscardConfirmable,
  pendingDiscardStillValid,
  settleFenced,
  splitWorkingTreeFiles,
  unstagedPaths,
} from "./GitActionsBar";

function assert(condition: unknown, message: string): asserts condition {
  if (!condition) throw new Error(`gitChangesModel: ${message}`);
}

const noopRun = async (): Promise<boolean> => true;

export async function runGitChangesModelTests(): Promise<{ passed: number }> {
  let passed = 0;

  const dualFile: WorkingTreeFile = {
    path: "src/app.ts",
    oldPath: null,
    status: "modified",
    additions: 5,
    deletions: 2,
    binary: false,
    staged: true,
    unstaged: true,
    stagedChange: { status: "added", oldPath: null, additions: 3, deletions: 0, binary: false },
    unstagedChange: { status: "modified", oldPath: null, additions: 2, deletions: 2, binary: false },
  };
  const untrackedFile: WorkingTreeFile = {
    path: "notes.md",
    oldPath: null,
    status: "untracked",
    additions: 1,
    deletions: 0,
    binary: false,
    staged: false,
    unstaged: true,
    stagedChange: null,
    unstagedChange: { status: "untracked", oldPath: null, additions: 1, deletions: 0, binary: false },
  };

  // 1. Splitting keeps a dual-changed file in both staged and unstaged with per-scope metadata.
  const split = splitWorkingTreeFiles([dualFile, untrackedFile]);
  assert(split.staged.length === 1 && split.unstaged.length === 2, "dual file appears in both staged and unstaged");
  assert(split.staged[0]?.status === "added" && split.staged[0].additions === 3 && split.staged[0].hasBothScopes, "staged side keeps staged stats and status");
  assert(split.unstaged[0]?.status === "modified" && split.unstaged[0].additions === 2 && split.unstaged[0].deletions === 2 && split.unstaged[0].hasBothScopes, "unstaged side keeps unstaged stats and status");
  assert(split.unstaged[1]?.status === "untracked" && !split.unstaged[1].hasBothScopes, "untracked file appears only in unstaged");
  passed += 1;

  // 2. Scoped sections render staged and unstaged separately with explicit discard labels.
  const tree: WorkingTreeChanges = {
    git: true,
    branch: "main",
    files: [dualFile, untrackedFile],
    truncated: false,
  };
  const sectionsHtml = renderToStaticMarkup(
    <WorkingTreeScopedSections
      projectId="proj-1"
      tree={tree}
      revision={1}
      busy={false}
      onRunAction={noopRun}
    />,
  );
  assert(sectionsHtml.includes('data-git-scope="staged"') && sectionsHtml.includes('data-git-scope="unstaged"'), "renders separate staged and unstaged containers");
  assert(sectionsHtml.includes(translate("en", "git.discardAll")), "staged section explicitly labels discard-all");
  assert(sectionsHtml.includes(translate("en", "git.discardUnstaged")), "unstaged section labels discard-unstaged");
  passed += 1;

  // 3. Truncated working tree never implies the truncated list is the whole commit.
  const exactCommitHtml = renderToStaticMarkup(<GitCommitBox checkoutKey="proj-1" tree={tree} busy={false} onRunAction={noopRun} />);
  assert(exactCommitHtml.includes("Commit (1)"), "non-truncated commit button shows exact staged count");
  assert(!exactCommitHtml.includes(translate("en", "git.truncatedCommitWarning")), "non-truncated commit hides truncation warning");

  const truncatedTree: WorkingTreeChanges = { ...tree, truncated: true };
  const truncatedCommitHtml = renderToStaticMarkup(<GitCommitBox checkoutKey="proj-1" tree={truncatedTree} busy={false} onRunAction={noopRun} />);
  assert(!truncatedCommitHtml.includes("Commit (1)"), "truncated commit button omits exact count");
  assert(truncatedCommitHtml.includes(translate("en", "git.commitStaged")), "truncated commit button uses generic staged label");
  assert(truncatedCommitHtml.includes(translate("en", "git.truncatedCommitWarning")), "truncated commit shows full-repo warning");

  const truncatedHeaderHtml = renderToStaticMarkup(
    <GitWorkingTreeHeader
      target={{ projectId: "proj-1" }}
      tree={truncatedTree}
      loading={false}
      busy={false}
      onRefresh={() => undefined}
      onRunAction={noopRun}
    />,
  );
  assert(truncatedHeaderHtml.includes("2+ files"), "truncated header marks count with +");

  const emptyTruncatedTree: WorkingTreeChanges = { git: true, branch: "main", files: [], truncated: true };
  const emptyTruncatedCommitHtml = renderToStaticMarkup(<GitCommitBox checkoutKey="proj-1" tree={emptyTruncatedTree} busy={false} onRunAction={noopRun} />);
  assert(emptyTruncatedCommitHtml.includes(translate("en", "git.truncatedCommitWarning")), "empty truncated tree still warns about full repo commit");
  passed += 1;

  // 4. Both Changes views (inspector and workbench) share WorkingTreeBody: commit box first, then Staged / Unstaged.
  const bodyHtml = renderToStaticMarkup(
    <WorkingTreeBody projectId="proj-1" tree={tree} loading={false} revision={1} busy={false} onRunAction={noopRun} />,
  );
  const commitAt = bodyHtml.indexOf(translate("en", "git.commitPlaceholder"));
  const stagedAt = bodyHtml.indexOf('data-git-scope="staged"');
  assert(commitAt >= 0 && stagedAt > commitAt && bodyHtml.indexOf('data-git-scope="unstaged"') > stagedAt, "commit box renders above the staged and unstaged cards");
  const cleanHtml = renderToStaticMarkup(
    <WorkingTreeBody projectId="proj-1" tree={{ ...tree, files: [] }} loading={false} revision={1} busy={false} onRunAction={noopRun} compact />,
  );
  assert(cleanHtml.includes(translate("en", "changes.clean")) && !cleanHtml.includes(translate("en", "git.commitPlaceholder")), "a clean tree shows only its note");
  passed += 1;

  // 5. Right-clicking a changed file: the shared file menu for its workspace path, plus Open in Diff Viewer.
  const t: TranslateFn = (key, params) => translate("en", key, params);
  const viewerTarget = { projectId: "proj-1", seatId: "seat-1", relPath: "src/app.ts", source: { kind: "worktree", scope: "staged" } } as const;
  const menu = changedFileMenu(t, { path: "src/app.ts", projectId: "proj-1", viewerTarget });
  assert(
    menu.target.kind === "file" && menu.target.path === "src/app.ts" && menu.target.projectId === "proj-1" && menu.target.seatId === "seat-1",
    "menu targets the file's workspace path in its seat's checkout",
  );
  assert(menu.extra.length === 1 && menu.extra[0]?.label === translate("en", "changes.openInViewer"), "adds Open in Diff Viewer");
  assert(changedFileMenu(t, { path: "a.bin", projectId: "proj-1" }).extra.length === 0, "no viewer entry without a viewer target");
  const binarySeatMenu = changedFileMenu(t, { path: "assets/logo.png", projectId: "proj-1", seatId: "seat-1", viewerTarget: null });
  assert(
    binarySeatMenu.target.kind === "file" && binarySeatMenu.target.seatId === "seat-1" && binarySeatMenu.extra.length === 0,
    "binary/pruned file menu retains seat checkout scope while omitting Open in Diff Viewer",
  );
  const caps = richMenuCapabilitiesFor({
    workbenchHosted: true,
    pocketHosted: false,
    transportMode: "tauri",
    capabilities: { workspacePathActions: true, workspaceFileRead: true, artifactPreview: true, desktopAuthority: true },
  });
  const entries = buildRichMenuEntries(t, menu.target, caps, { extra: menu.extra });
  const last = entries[entries.length - 1];
  assert(
    entries.some((entry) => entry.id === "copyRelativePath") && entries[entries.length - 2]?.kind === "separator" && last?.id === "openInDiffViewer",
    "shared path actions first, then the viewer entry after a separator",
  );
  passed += 1;

  // 6. VS Code style header: branch and count on the left, only Refresh + `⋯` on the right; the actions live in the menu.
  const headerHtml = renderToStaticMarkup(
    <GitWorkingTreeHeader target={{ projectId: "proj-1" }} tree={tree} loading={false} busy={false} onRefresh={() => undefined} onRunAction={noopRun} />,
  );
  assert(headerHtml.includes('aria-label="More Git actions"') && headerHtml.includes('aria-haspopup="menu"'), "the header offers the ⋯ menu button");
  assert(headerHtml.includes('aria-label="Refresh"') && headerHtml.includes("main") && headerHtml.includes("2 files"), "Refresh, branch, and file count stay visible");
  assert(!headerHtml.includes(">Stage all<") && !headerHtml.includes(">Unstage all<") && !headerHtml.includes(">Push<"), "no inline Stage all / Unstage all / Push buttons");
  const noGitHtml = renderToStaticMarkup(
    <GitWorkingTreeHeader target={{ projectId: "proj-1" }} tree={{ git: false, branch: null, files: [], truncated: false }} loading={false} busy={false} onRefresh={() => undefined} onRunAction={noopRun} />,
  );
  assert(!noGitHtml.includes("More Git actions") && noGitHtml.includes('aria-label="Refresh"'), "a folder without Git keeps only Refresh");
  assert(unstagedPaths([dualFile, untrackedFile, dualFile]).join() === "src/app.ts,notes.md", "discard-all targets each unstaged path once");
  passed += 1;

  // 7. The ⋯ menu: grouped like VS Code Source Control, with disabled states and handlers wired.
  const fired: string[] = [];
  const handlers = {
    onStageAll: () => fired.push("stage"),
    onUnstageAll: () => fired.push("unstage"),
    onDiscardAll: () => fired.push("discard"),
    onPush: () => fired.push("push"),
    onRefresh: () => fired.push("refresh"),
  };
  const base: GitWorkingTreeMenuState = {
    git: true, branch: "main", hasStaged: true, hasUnstaged: true, discardPaths: ["src/app.ts", "notes.md"], truncated: false, conflicted: false, busy: false, preparingPush: false,
  };
  const isItem = (entry: GuildMenuEntry): entry is GuildMenuItem => entry.kind !== "separator" && entry.kind !== "title";
  const itemOf = (entries: GuildMenuEntry[], id: string): GuildMenuItem => {
    const found = entries.find((entry): entry is GuildMenuItem => isItem(entry) && entry.id === id);
    if (!found) throw new Error(`gitChangesModel: menu item ${id}`);
    return found;
  };
  const menu7 = gitWorkingTreeMenuItems(t, base, handlers);
  assert(
    menu7.map((entry) => entry.id).join() === "changes,stageAll,unstageAll,discardAll,sep-remote,remote,push,refresh",
    "Changes section, separator, then Branch & remote with Push... and Refresh",
  );
  assert(itemOf(menu7, "push").label === "Push..." && itemOf(menu7, "discardAll").danger === true, "Push... opens the preview, Discard is the danger action");
  assert(menu7.filter(isItem).every((entry) => !entry.disabled), "everything is enabled with staged and unstaged changes on a branch");
  for (const id of ["stageAll", "unstageAll", "discardAll", "push", "refresh"]) itemOf(menu7, id).onSelect();
  assert(fired.join() === "stage,unstage,discard,push,refresh", "each item runs its own handler");

  const clean = gitWorkingTreeMenuItems(t, { ...base, hasStaged: false, hasUnstaged: false, discardPaths: [] }, handlers);
  assert(itemOf(clean, "stageAll").disabled && itemOf(clean, "unstageAll").disabled && itemOf(clean, "discardAll").disabled && !itemOf(clean, "push").disabled, "a clean tree can still push");
  const truncatedMenu = gitWorkingTreeMenuItems(t, { ...base, truncated: true, discardPaths: [] }, handlers);
  assert(itemOf(truncatedMenu, "discardAll").disabled && itemOf(truncatedMenu, "discardAll").title === translate("en", "git.discardAllTruncated"), "a truncated list never discards blindly");
  const detached = gitWorkingTreeMenuItems(t, { ...base, branch: null }, handlers);
  assert(itemOf(detached, "push").disabled && itemOf(detached, "push").title === translate("en", "git.pushNoBranch"), "detached HEAD cannot push");
  const busyMenu = gitWorkingTreeMenuItems(t, { ...base, busy: true }, handlers);
  assert(busyMenu.filter(isItem).every((entry) => entry.disabled), "a running action disables the whole menu");
  assert(gitWorkingTreeMenuItems(t, { ...base, git: false }, handlers).map((entry) => entry.id).join() === "refresh", "without Git only Refresh remains");
  passed += 1;

  // 8. A conflicted unstaged file blocks "Discard all" (the daemon would reject the whole batch) with a reason.
  const conflictedFile: WorkingTreeFile = {
    path: "src/merge.ts",
    oldPath: null,
    status: "conflicted",
    additions: 0,
    deletions: 0,
    binary: false,
    staged: false,
    unstaged: true,
    stagedChange: null,
    unstagedChange: { status: "conflicted", oldPath: null, additions: 0, deletions: 0, binary: false },
  };
  assert(hasConflictedUnstaged([dualFile, conflictedFile]) && !hasConflictedUnstaged([dualFile, untrackedFile]), "conflicts are spotted among unstaged files");
  const conflictMenu = gitWorkingTreeMenuItems(t, { ...base, conflicted: true, discardPaths: [] }, handlers);
  assert(
    itemOf(conflictMenu, "discardAll").disabled && itemOf(conflictMenu, "discardAll").title === translate("en", "git.discardAllConflicted"),
    "conflicts disable Discard all and say why",
  );
  assert(!itemOf(conflictMenu, "stageAll").disabled, "conflicts still allow staging the resolution");
  passed += 1;

  // 9. A Discard all confirmation stays bound to the reviewed checkout and the exact reviewed paths.
  const reviewed = { resetKey: "proj-1::main", paths: ["src/app.ts", "notes.md"] };
  assert(pendingDiscardStillValid(reviewed, "proj-1::main", ["notes.md", "src/app.ts"]), "the same paths in any order stay valid");
  assert(!pendingDiscardStillValid(reviewed, "proj-1::feature", ["src/app.ts", "notes.md"]), "a branch or checkout switch invalidates it");
  assert(!pendingDiscardStillValid(reviewed, "proj-1::main", ["src/app.ts", "notes.md", "secrets.env"]), "a new file the user never reviewed invalidates it");
  assert(!pendingDiscardStillValid(reviewed, "proj-1::main", ["src/app.ts"]), "a vanished file invalidates it");
  assert(!pendingDiscardStillValid(reviewed, "proj-1::main", ["src/app.ts", "other.md"]), "a swapped file invalidates it");
  assert(!pendingDiscardStillValid(reviewed, "proj-1::main", []), "a list emptied by truncation or a conflict invalidates it");
  const samePaths = ["src/app.ts", "notes.md"];
  assert(pendingDiscardConfirmable(reviewed, "proj-1::main", { truncated: false, conflicted: false, paths: samePaths }), "an unchanged clean tree stays confirmable");
  assert(!pendingDiscardConfirmable(reviewed, "proj-1::main", { truncated: true, conflicted: false, paths: samePaths }), "a truncated tree is never confirmable");
  assert(!pendingDiscardConfirmable(reviewed, "proj-1::main", { truncated: false, conflicted: true, paths: samePaths }), "a conflicted tree is never confirmable");
  assert(!pendingDiscardConfirmable(null, "proj-1::main", { truncated: false, conflicted: false, paths: samePaths }), "no pending confirmation is never confirmable");
  passed += 1;

  // 10. A preview_push reply from an older generation (checkout/branch switch or newer preview) is dropped.
  let generation = 1;
  const outcomes: string[] = [];
  let resolveSlow: (value: string) => void = () => undefined;
  const slow = settleFenced(1, () => generation, new Promise<string>((resolve) => { resolveSlow = resolve; }), (v) => outcomes.push(`value:${v}`), () => outcomes.push("error"));
  generation += 1; // resetKey changed while the preview was in flight
  resolveSlow("old-branch");
  assert((await slow) === false && outcomes.length === 0, "a stale success never opens the confirmation");
  const staleFailure = settleFenced(1, () => generation, Promise.reject(new Error("gone")), (v) => outcomes.push(`value:${v}`), () => outcomes.push("error"));
  assert((await staleFailure) === false && outcomes.length === 0, "a stale failure never toasts");
  const fresh = await settleFenced(generation, () => generation, Promise.resolve("main"), (v) => outcomes.push(`value:${v}`), () => outcomes.push("error"));
  const freshFailure = await settleFenced(generation, () => generation, Promise.reject(new Error("nope")), (v) => outcomes.push(`value:${v}`), () => outcomes.push("error"));
  assert(fresh && freshFailure && outcomes.join() === "value:main,error", "the current generation applies its value or error");
  const thrown: unknown[] = [];
  const syncThrow = await settleFenced(
    generation,
    () => generation,
    deferredRequest<string>(() => { throw new Error("queue closed"); }),
    () => thrown.push("value"),
    (error) => thrown.push(error),
  );
  assert(syncThrow && thrown.length === 1 && thrown[0] instanceof Error && thrown[0].message === "queue closed", "a synchronous throw while starting the request reaches the error handler");
  passed += 1;

  return { passed };
}
