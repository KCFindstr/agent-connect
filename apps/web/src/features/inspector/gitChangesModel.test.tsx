import type { WorkingTreeChanges, WorkingTreeFile } from "@acr/shared-types";
import { renderToStaticMarkup } from "react-dom/server";

import { translate } from "../../i18n/translate";
import { WorkingTreeScopedSections } from "./ChangesSection";
import { GitCommitBox, GitWorkingTreeHeader, splitWorkingTreeFiles } from "./GitActionsBar";

function assert(condition: unknown, message: string): asserts condition {
  if (!condition) throw new Error(`gitChangesModel: ${message}`);
}

const noopRun = async (): Promise<boolean> => true;

export function runGitChangesModelTests(): { passed: number } {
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
  const exactCommitHtml = renderToStaticMarkup(<GitCommitBox tree={tree} busy={false} onRunAction={noopRun} />);
  assert(exactCommitHtml.includes("Commit (1)"), "non-truncated commit button shows exact staged count");
  assert(!exactCommitHtml.includes(translate("en", "git.truncatedCommitWarning")), "non-truncated commit hides truncation warning");

  const truncatedTree: WorkingTreeChanges = { ...tree, truncated: true };
  const truncatedCommitHtml = renderToStaticMarkup(<GitCommitBox tree={truncatedTree} busy={false} onRunAction={noopRun} />);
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
  const emptyTruncatedCommitHtml = renderToStaticMarkup(<GitCommitBox tree={emptyTruncatedTree} busy={false} onRunAction={noopRun} />);
  assert(emptyTruncatedCommitHtml.includes(translate("en", "git.truncatedCommitWarning")), "empty truncated tree still warns about full repo commit");
  passed += 1;

  return { passed };
}
