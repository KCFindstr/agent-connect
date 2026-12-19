/** Recent commits in the Changes view: ref badges, paging, row rendering, wire guards and the demo history. */
import type { GitCommitHistory, GitCommitSummary, GitRefDecoration } from "@acr/shared-types";
import { renderToStaticMarkup } from "react-dom/server";

import { translate } from "../../i18n/translate";
import { createDemoSandboxClient } from "../../services/demoSandbox";
import { DEMO_BRANCH } from "../../services/demo/constants";
import { DaemonClientError } from "../../services/errors";
import { isFileDiff, isGitCommitDetail, isGitCommitHistory } from "../../services/wireGuards";
import { CommitRow, SyncPill, commitMarker, commitRefBadges, mergeCommitPages } from "./GitCommitsSection";

function assert(condition: unknown, message: string): asserts condition {
  if (!condition) throw new Error(`gitCommitsModel: ${message}`);
}

const SHA_A = "a".repeat(40);
const SHA_B = "b".repeat(40);
const SHA_C = "c".repeat(40);

function commit(sha: string, extra: Partial<GitCommitSummary> = {}): GitCommitSummary {
  return {
    sha,
    shortSha: sha.slice(0, 7),
    parents: [],
    subject: `subject ${sha.slice(0, 1)}`,
    authorName: "Ada",
    authoredAt: "2026-12-18T10:00:00+08:00",
    refs: [],
    isHead: false,
    onUpstream: true,
    ...extra,
  };
}

async function rejects(promise: Promise<unknown>, code: string, message: string): Promise<void> {
  try {
    await promise;
  } catch (error) {
    assert(error instanceof DaemonClientError && error.code === code, `${message}: expected ${code}, got ${String(error)}`);
    return;
  }
  throw new Error(`gitCommitsModel: ${message}: expected a rejection`);
}

export async function runGitCommitsModelTests(): Promise<{ passed: number }> {
  let passed = 0;

  // 1. Badges: the current branch absorbs its upstream twin, then locals, remotes and tags in order.
  const refs: GitRefDecoration[] = [
    { kind: "tag", name: "v0.1.1", isCurrent: false },
    { kind: "remote", name: "fork/main", isCurrent: false },
    { kind: "local", name: "main", isCurrent: true },
    { kind: "remote", name: "origin/main", isCurrent: true },
    { kind: "local", name: "release", isCurrent: false },
  ];
  const badges = commitRefBadges(refs);
  assert(badges.map((badge) => `${badge.kind}:${badge.label}`).join(",") === "local:main,local:release,remote:fork/main,tag:v0.1.1", `badge order: ${badges.map((b) => b.label).join(",")}`);
  assert(badges[0]?.current && badges[0].remote === "origin/main", "the current branch carries its upstream");
  assert(badges.every((badge) => badge.label !== "origin/main"), "the absorbed upstream is not listed twice");
  const detached = commitRefBadges([
    { kind: "local", name: "main", isCurrent: false },
    { kind: "head", name: "HEAD", isCurrent: true },
  ]);
  assert(detached[0]?.kind === "head" && detached[0].current, "a detached HEAD leads");
  const unrelated = commitRefBadges([{ kind: "local", name: "main", isCurrent: false }, { kind: "remote", name: "origin/mainline", isCurrent: false }]);
  assert(unrelated.length === 2 && unrelated[0]?.remote === null, "only a same-named remote branch is folded in");
  passed += 1;

  // 2. Paging drops commits already listed and restarts if HEAD changes; markers follow the commit.
  const first: GitCommitHistory = { git: true, headSha: SHA_A, branch: "main", upstream: "origin/main", ahead: 1, behind: 0, commits: [commit(SHA_A), commit(SHA_B)], hasMore: true };
  const merged = mergeCommitPages(first, { ...first, ahead: 2, commits: [commit(SHA_B), commit(SHA_C)], hasMore: false });
  assert(merged.commits.map((item) => item.sha).join() === [SHA_A, SHA_B, SHA_C].join(), "pages merge without duplicates");
  assert(!merged.hasMore && merged.ahead === 2, "the later page decides hasMore and the counts");
  const restarted = mergeCommitPages(first, { ...first, headSha: SHA_C, commits: [commit(SHA_C)], hasMore: false });
  assert(restarted.commits.map((item) => item.sha).join() === SHA_C, "pagination restarts cleanly when HEAD changes");
  assert(commitMarker(commit(SHA_A, { isHead: true, parents: [SHA_B, SHA_C] }), true) === "head", "HEAD wins over merge");
  assert(commitMarker(commit(SHA_A, { parents: [SHA_B, SHA_C] }), true) === "merge", "two parents is a merge");
  assert(commitMarker(commit(SHA_A, { onUpstream: false }), true) === "outgoing", "unpushed commits are outgoing");
  assert(commitMarker(commit(SHA_A, { onUpstream: null }), true) === "commit", "unknown upstream reachability is not marked outgoing");
  assert(commitMarker(commit(SHA_A, { onUpstream: false }), false) === "commit", "no upstream, no outgoing marker");
  passed += 1;

  // 3. A row renders its subject, short id, author, badges and marker; the sync pill shows the arrows.
  const rowHtml = renderToStaticMarkup(
    <ol>
      <CommitRow projectId="proj-1" commit={commit(SHA_A, { isHead: true, subject: "fix: a | b \"c\"", refs })} hasUpstream last />
    </ol>,
  );
  assert(rowHtml.includes("fix: a | b &quot;c&quot;") && rowHtml.includes("aaaaaaa") && rowHtml.includes("Ada"), "row shows subject, short id and author");
  assert(rowHtml.includes('data-ref-kind="local"') && rowHtml.includes("origin/main"), "row shows the current branch with its upstream folded in");
  assert(!rowHtml.includes('data-ref-kind="tag"'), "badges past the first two stay folded");
  assert(rowHtml.includes(translate("en", "git.commits.moreRefs", { count: 2 })), "extra refs fold into +N");
  assert(rowHtml.includes('data-commit-marker="head"'), "HEAD gets its own marker");
  assert(rowHtml.includes(translate("en", "git.commits.copySha")), "row offers copying the commit id");
  const emptyRowHtml = renderToStaticMarkup(<CommitRow projectId="proj-1" commit={commit(SHA_A, { subject: "   " })} hasUpstream last />);
  assert(emptyRowHtml.includes(translate("en", "git.commits.noSubject")), "empty commit subject renders fallback label");
  const pillHtml = renderToStaticMarkup(<SyncPill history={{ ...first, ahead: 2, behind: 1 }} />);
  assert(pillHtml.includes("origin/main") && pillHtml.includes("↑2") && pillHtml.includes("↓1"), "sync pill shows upstream and counts");
  assert(renderToStaticMarkup(<SyncPill history={{ ...first, upstream: null }} />) === "", "no upstream, no pill");
  passed += 1;

  // 4. Wire guards accept well-formed history and reject option-like ids or unknown ref kinds.
  assert(isGitCommitHistory(first), "guard accepts a history page");
  assert(isGitCommitHistory({ ...first, headSha: null, commits: [commit(SHA_A, { onUpstream: null })] }), "guard accepts null headSha and unknown onUpstream");
  assert(!isGitCommitHistory({ ...first, headSha: "--all" }), "guard rejects non-hex headSha");
  assert(!isGitCommitHistory({ ...first, commits: [commit("--all")] }), "guard rejects a non-hex id");
  assert(!isGitCommitHistory({ ...first, commits: [commit(SHA_A, { refs: [{ kind: "branch", name: "x", isCurrent: false } as unknown as GitRefDecoration] })] }), "guard rejects unknown ref kinds");
  assert(!isGitCommitHistory({ ...first, ahead: -1 }), "guard rejects negative counts");
  assert(isGitCommitDetail({ sha: SHA_A, parents: [], files: [{ path: "a.ts", oldPath: null, status: "modified", additions: 1, deletions: 0, binary: false }], truncated: false }), "guard accepts commit detail");
  assert(!isGitCommitDetail({ sha: SHA_A, parents: [], files: [{ path: "a.ts", oldPath: null, status: "untracked", additions: 1, deletions: 0, binary: false }], truncated: false }), "commit files are never untracked");
  passed += 1;

  // 5. The demo sandbox seeds a feature branch two ahead, one behind, with pages, files and diffs.
  const client = createDemoSandboxClient();
  const snapshot = await client.getCampusSnapshot();
  const repoPod = snapshot.projects.find((pod) => pod.repoPath !== null && snapshot.projectWorkspaces?.find((ws) => ws.projectId === pod.id)?.gitBranch === DEMO_BRANCH);
  assert(repoPod, "the demo has a pod on the feature branch");
  const page = await client.listGitCommits({ projectId: repoPod.id });
  assert(isGitCommitHistory(page), "demo history passes the wire guard");
  assert(page.git && page.branch === DEMO_BRANCH && page.upstream === `origin/${DEMO_BRANCH}`, "demo history tracks its upstream");
  assert(page.ahead === 2 && page.behind === 1, "demo is two ahead and one behind");
  assert(page.commits.length === 30 && page.hasMore, "first page holds the default 30 and has more");
  const head = page.commits[0]!;
  assert(head.isHead && !head.onUpstream && head.refs.some((ref) => ref.kind === "local" && ref.name === DEMO_BRANCH && ref.isCurrent), "HEAD carries the current branch");
  const upstreamTip = page.commits.find((item) => item.refs.some((ref) => ref.kind === "remote" && ref.isCurrent));
  assert(upstreamTip?.onUpstream && page.commits.indexOf(upstreamTip) === 2, "the upstream tip sits two below HEAD");
  assert(page.commits.some((item) => item.parents.length === 2), "the demo has a merge commit");
  const release = page.commits.find((item) => item.refs.some((ref) => ref.kind === "tag" && ref.name === "v0.1.1"));
  assert(release?.refs.some((ref) => ref.kind === "remote" && ref.name === "origin/main") && release.refs.some((ref) => ref.kind === "local" && ref.name === "main"), "the release carries main, origin/main and its tag");
  const rest = await client.listGitCommits({ projectId: repoPod.id, skip: page.commits.length });
  assert(rest.commits.length === 12 && !rest.hasMore, "the second page finishes the history");
  const clamped = await client.listGitCommits({ projectId: repoPod.id, limit: 1000 });
  assert(clamped.commits.length === 42, "limit is clamped to the history length under 100");
  await rejects(client.listGitCommits({ projectId: repoPod.id, skip: 100_001 }), "INVALID_INPUT", "too deep a page");

  const detail = await client.getGitCommitDetail({ projectId: repoPod.id, sha: head.shortSha });
  assert(isGitCommitDetail(detail) && detail.sha === head.sha && detail.files.length === 2, "commit detail resolves a short id");
  const file = detail.files[0]!;
  const diff = await client.getGitCommitFileDiff({ projectId: repoPod.id, sha: head.sha, path: file.path });
  assert(isFileDiff(diff) && diff.diff.startsWith(`diff --git a/${file.path}`), "commit file diff is a unified diff");
  const renamedCommit = page.commits.find((item) => item.subject.includes("floor plan"));
  assert(renamedCommit, "the demo has a commit with a rename");
  const renamedDetail = await client.getGitCommitDetail({ projectId: repoPod.id, sha: renamedCommit.sha });
  assert(renamedDetail.files.some((item) => item.status === "renamed" && item.oldPath !== null), "renames keep their old path");
  await rejects(client.getGitCommitDetail({ projectId: repoPod.id, sha: "--all" }), "INVALID_INPUT", "option-like id");
  await rejects(client.getGitCommitDetail({ projectId: repoPod.id, sha: "0000000" }), "NOT_FOUND", "unknown id");
  await rejects(client.getGitCommitFileDiff({ projectId: repoPod.id, sha: head.sha, path: "not/in/commit.ts" }), "NOT_FOUND", "path outside the commit");

  // Committing in the demo moves HEAD and the ahead count.
  await client.runGitAction({ projectId: repoPod.id, action: { kind: "stage_all" } });
  const committed = await client.runGitAction({ projectId: repoPod.id, action: { kind: "commit", message: "feat: demo commit" } });
  const after = await client.listGitCommits({ projectId: repoPod.id, limit: 5 });
  assert(after.commits[0]?.subject === "feat: demo commit" && after.commits[0].sha.startsWith(committed.commitSha ?? "-"), "a demo commit lands on HEAD");
  assert(after.ahead === 3 && !after.commits[1]?.isHead, "the new commit is outgoing");
  const plainPod = snapshot.projects.find((pod) => pod.repoPath === null);
  if (plainPod) {
    const none = await client.listGitCommits({ projectId: plainPod.id });
    assert(!none.git && none.commits.length === 0 && !none.hasMore, "a folder without Git has no history");
  }
  passed += 1;

  return { passed };
}
