/**
 * Recent commits under the uncommitted changes (like the Commits list in VS Code's Source Control):
 * a timeline of HEAD's history with branch, remote and tag badges, the upstream's ahead/behind
 * counts, and per-commit files whose diffs open on demand.
 */
import type { GitCommitDetail, GitCommitHistory, GitCommitSummary, GitRefDecoration, GitRefKind, ProjectId, SeatId } from "@acr/shared-types";
import { ChevronDown, ChevronRight, Cloud, Copy, GitBranch, GitCommitHorizontal, RefreshCw, Tag } from "lucide-react";
import type { ReactElement, ReactNode } from "react";
import { useCallback, useEffect, useId, useRef, useState } from "react";

import { useI18n } from "../../i18n";
import { toDaemonClientError } from "../../services";
import { useGuildStore } from "../../stores";
import { getClient } from "../../stores/guild/support";
import type { ToneName } from "../../ui";
import { GuildBadge, GuildButton, cx, pushToast } from "../../ui";
import { commitDiffReviewKey } from "../review/reviewDraftStore";
import { showManualCopy, writeClipboardText } from "../shared/clipboard";
import { useFormatters } from "../shared/format";
import { FileRow } from "./ChangesFileRow";

export const COMMIT_PAGE_SIZE = 30;
const MAX_PAGE_SIZE = 100;
/** Badges shown inline on a commit row; the rest fold into a `+N` badge. */
export const VISIBLE_REF_BADGES = 2;

export interface CommitRefBadge {
  key: string;
  kind: GitRefKind;
  label: string;
  current: boolean;
  /** A remote branch on the same commit folded into this local badge, e.g. `origin/main`. */
  remote: string | null;
}

const KIND_ORDER: Readonly<Record<GitRefKind, number>> = { head: 0, local: 1, remote: 2, tag: 3 };

/**
 * Badges for a commit's refs, current first: a local branch absorbs its same-named remote branch on
 * the same commit (VS Code shows `main` with a cloud), remote `HEAD` aliases never reach here.
 */
export function commitRefBadges(refs: readonly GitRefDecoration[]): CommitRefBadge[] {
  const remotes = refs.filter((ref) => ref.kind === "remote");
  const absorbed = new Set<string>();
  const badges: CommitRefBadge[] = [];
  for (const ref of refs) {
    if (ref.kind === "remote") continue;
    let remote: string | null = null;
    if (ref.kind === "local") {
      const twins = remotes.filter((candidate) => !absorbed.has(candidate.name) && candidate.name.endsWith(`/${ref.name}`) && candidate.name.length > ref.name.length + 1);
      const twin = twins.find((candidate) => candidate.isCurrent) ?? twins.find((candidate) => candidate.name === `origin/${ref.name}`) ?? null;
      if (twin) {
        absorbed.add(twin.name);
        remote = twin.name;
      }
    }
    badges.push({ key: `${ref.kind}:${ref.name}`, kind: ref.kind, label: ref.name, current: ref.isCurrent, remote });
  }
  for (const ref of remotes) {
    if (!absorbed.has(ref.name)) badges.push({ key: `remote:${ref.name}`, kind: "remote", label: ref.name, current: ref.isCurrent, remote: null });
  }
  return badges
    .map((badge, index) => ({ badge, index }))
    .sort((a, b) =>
      Number(b.badge.current && b.badge.kind !== "remote") - Number(a.badge.current && a.badge.kind !== "remote") ||
      KIND_ORDER[a.badge.kind] - KIND_ORDER[b.badge.kind] ||
      Number(b.badge.current) - Number(a.badge.current) ||
      a.index - b.index)
    .map(({ badge }) => badge);
}

/** Appends a later page, restarting cleanly if HEAD changed (branch switch / rebase / new commit). */
export function mergeCommitPages(previous: GitCommitHistory, next: GitCommitHistory): GitCommitHistory {
  if (previous.headSha !== next.headSha) return next;
  const seen = new Set(previous.commits.map((commit) => commit.sha));
  return { ...next, commits: [...previous.commits, ...next.commits.filter((commit) => !seen.has(commit.sha))] };
}

type CommitMarker = "head" | "merge" | "outgoing" | "commit";

/** How a commit's dot on the timeline is drawn. */
export function commitMarker(commit: GitCommitSummary, hasUpstream: boolean): CommitMarker {
  if (commit.isHead) return "head";
  if (commit.parents.length > 1) return "merge";
  if (hasUpstream && commit.onUpstream === false) return "outgoing";
  return "commit";
}

// Remembered for the session, so collapsing it once keeps it collapsed in every Changes view.
let rememberedOpen = true;

interface CommitsState {
  key: string;
  history: GitCommitHistory | null;
  failed: boolean;
  loading: boolean;
  loadingMore: boolean;
}

const IDLE: CommitsState = { key: "", history: null, failed: false, loading: false, loadingMore: false };

/** HEAD's recent commits; reloads when shown, on refresh, and when `refreshKey` changes. */
export function useGitCommits(
  projectId: ProjectId,
  seatId: SeatId | undefined,
  active: boolean,
  refreshKey: number,
): { history: GitCommitHistory | null; failed: boolean; loading: boolean; loadingMore: boolean; refresh: () => void; loadMore: () => void } {
  const session = useGuildStore((state) => `${state.sessionGen}:${state.confirmedEpoch ?? "-"}`);
  const key = `${session}:${projectId}:${seatId ?? ""}`;
  const [state, setState] = useState<CommitsState>(IDLE);
  const [nonce, setNonce] = useState(0);
  const generation = useRef(0);
  // How many commits this checkout has listed, so a refresh keeps the pages already loaded.
  const loaded = useRef({ key: "", count: 0 });
  const refresh = useCallback(() => setNonce((n) => n + 1), []);

  useEffect(() => {
    if (!active) return undefined;
    let cancelled = false;
    // A new load drops any "load more" still in flight.
    generation.current += 1;
    const shown = loaded.current.key === key ? loaded.current.count : 0;
    const limit = Math.min(MAX_PAGE_SIZE, Math.max(COMMIT_PAGE_SIZE, shown));
    setState((prev) => ({ ...(prev.key === key ? prev : IDLE), key, loading: true, loadingMore: false }));
    getClient()
      .listGitCommits(seatId ? { projectId, seatId, limit } : { projectId, limit })
      .then((history) => {
        if (cancelled) return;
        loaded.current = { key, count: history.commits.length };
        setState({ key, history, failed: false, loading: false, loadingMore: false });
      })
      .catch(() => {
        if (cancelled) return;
        setState((prev) => ({ key, history: prev.key === key ? prev.history : null, failed: true, loading: false, loadingMore: false }));
      });
    return () => {
      cancelled = true;
    };
  }, [key, projectId, seatId, active, refreshKey, nonce]);

  const visible = state.key === key ? state : IDLE;
  const loadMore = useCallback(() => {
    const history = visible.history;
    if (!history?.hasMore || visible.loading || visible.loadingMore) return;
    const current = generation.current;
    setState((prev) => ({ ...prev, loadingMore: true }));
    const skip = history.commits.length;
    getClient()
      .listGitCommits(seatId ? { projectId, seatId, limit: COMMIT_PAGE_SIZE, skip } : { projectId, limit: COMMIT_PAGE_SIZE, skip })
      .then((next) => {
        if (generation.current !== current) return;
        if (next.headSha !== history.headSha) {
          loaded.current = { key, count: COMMIT_PAGE_SIZE };
          setState((prev) => (prev.key === key && prev.history === history ? { ...prev, loadingMore: false } : prev));
          refresh();
          return;
        }
        const merged = mergeCommitPages(history, next);
        loaded.current = { key, count: merged.commits.length };
        setState((prev) => (prev.key === key && prev.history === history ? { ...prev, history: merged, loadingMore: false } : prev));
      })
      .catch((caught: unknown) => {
        if (generation.current !== current) return;
        setState((prev) => ({ ...prev, loadingMore: false }));
        pushToast({ tone: "warning", title: toDaemonClientError(caught).message });
      });
  }, [visible.history, visible.loading, visible.loadingMore, seatId, projectId, key, refresh]);

  return { history: visible.history, failed: visible.failed, loading: visible.loading, loadingMore: visible.loadingMore, refresh, loadMore };
}

const BADGE_TONE: Readonly<Record<GitRefKind, ToneName>> = { head: "rose", local: "wood", remote: "sky", tag: "lavender" };

function RefBadge({ badge }: { badge: CommitRefBadge }): ReactElement {
  const { t } = useI18n();
  const title =
    badge.kind === "head"
      ? t("git.branch.detached")
      : badge.kind === "tag"
        ? t("git.commits.ref.tag", { name: badge.label })
        : badge.kind === "remote"
          ? t(badge.current ? "git.commits.ref.upstream" : "git.commits.ref.remote", { name: badge.label })
          : `${t(badge.current ? "git.commits.ref.current" : "git.commits.ref.local", { name: badge.label })}${badge.remote ? ` · ${badge.remote}` : ""}`;
  const icon: ReactNode =
    badge.kind === "tag" ? <Tag size={10} strokeWidth={2.5} /> :
    badge.kind === "remote" ? <Cloud size={10} strokeWidth={2.5} /> :
    badge.kind === "head" ? <GitCommitHorizontal size={10} strokeWidth={2.5} /> : (
      <span className="inline-flex items-center gap-0.5">
        <GitBranch size={10} strokeWidth={2.5} />
        {badge.remote ? <Cloud size={10} strokeWidth={2.5} /> : null}
      </span>
    );
  const tone: ToneName = badge.kind === "local" && badge.current ? "gold" : BADGE_TONE[badge.kind];
  return (
    <GuildBadge
      size="sm"
      tone={tone}
      variant={badge.current && badge.kind !== "remote" ? "solid" : badge.kind === "remote" && !badge.current ? "outline" : "soft"}
      icon={icon}
      title={title}
      data-ref-kind={badge.kind}
      className="min-w-0 max-w-[8.5rem] shrink text-[10.5px] [&_.pcr-badge-label]:truncate"
    >
      {badge.label}
    </GuildBadge>
  );
}

function RefBadges({ refs }: { refs: readonly GitRefDecoration[] }): ReactElement | null {
  const { t } = useI18n();
  const badges = commitRefBadges(refs);
  if (badges.length === 0) return null;
  const shown = badges.slice(0, VISIBLE_REF_BADGES);
  const hidden = badges.slice(VISIBLE_REF_BADGES);
  return (
    <span className="ms-auto flex min-w-0 shrink items-center justify-end gap-1">
      {shown.map((badge) => <RefBadge key={badge.key} badge={badge} />)}
      {hidden.length > 0 ? (
        <GuildBadge size="sm" tone="neutral" title={hidden.map((badge) => badge.remote ? `${badge.label} · ${badge.remote}` : badge.label).join(", ")} className="flex-none text-[10.5px]">
          {t("git.commits.moreRefs", { count: hidden.length })}
        </GuildBadge>
      ) : null}
    </span>
  );
}

function TimelineDot({ marker }: { marker: CommitMarker }): ReactElement {
  const { t } = useI18n();
  const title = marker === "head" ? "HEAD" : marker === "merge" ? t("git.commits.merge") : marker === "outgoing" ? t("git.commits.outgoing") : undefined;
  return (
    <span
      aria-hidden="true"
      title={title}
      data-commit-marker={marker}
      className={cx(
        "absolute start-[9px] top-[10px] z-[1] -translate-x-1/2 rtl:translate-x-1/2",
        marker === "head" && "size-[11px] rounded-full bg-gold-deep ring-2 ring-parchment-elevated",
        marker === "merge" && "size-[9px] rotate-45 rounded-[2px] border-2 border-lavender-deep bg-parchment-elevated",
        marker === "outgoing" && "size-[9px] rounded-full border-2 border-mint-deep bg-parchment-elevated",
        marker === "commit" && "size-[7px] rounded-full bg-oak",
      )}
    />
  );
}

function CommitFiles({ projectId, seatId, commit, bodyId }: { projectId: ProjectId; seatId?: SeatId; commit: GitCommitSummary; bodyId: string }): ReactElement {
  const { t } = useI18n();
  const [state, setState] = useState<{ detail: GitCommitDetail | null; error: string | null }>({ detail: null, error: null });
  useEffect(() => {
    let cancelled = false;
    getClient()
      .getGitCommitDetail(seatId ? { projectId, seatId, sha: commit.sha } : { projectId, sha: commit.sha })
      .then((detail) => {
        if (!cancelled) setState({ detail, error: null });
      })
      .catch((caught: unknown) => {
        if (!cancelled) setState({ detail: null, error: toDaemonClientError(caught).message });
      });
    return () => {
      cancelled = true;
    };
  }, [projectId, seatId, commit.sha]);
  const detail = state.detail;
  return (
    <div id={bodyId} className="pb-1.5">
      {state.error ? (
        <p className="px-1.5 text-[12px] text-rose-deep">{state.error}</p>
      ) : detail === null ? (
        <p className="px-1.5 text-[12px] text-ink-muted">{t("common.loading")}</p>
      ) : detail.files.length === 0 ? (
        <p className="px-1.5 text-[12px] text-ink-muted">{t("git.commits.noFiles")}</p>
      ) : (
        <ul className="flex flex-col">
          {detail.files.map((file) => (
            <FileRow
              key={file.path}
              path={file.path}
              oldPath={file.oldPath}
              kind={file.status}
              additions={file.additions}
              deletions={file.deletions}
              binary={file.binary}
              load={() =>
                getClient().getGitCommitFileDiff(
                  seatId ? { projectId, seatId, sha: detail.sha, path: file.path } : { projectId, sha: detail.sha, path: file.path },
                )
              }
              reviewKey={commitDiffReviewKey(projectId, seatId, detail.sha, file.path)}
              projectId={projectId}
              viewerTarget={{
                projectId,
                relPath: file.path,
                ...(file.oldPath ? { oldPath: file.oldPath } : {}),
                source: { kind: "commit", sha: detail.sha },
                ...(seatId ? { seatId } : {}),
              }}
            />
          ))}
        </ul>
      )}
      {detail?.truncated ? <p className="px-1.5 pt-0.5 text-[11.5px] text-ink-muted">{t("changes.listTruncated")}</p> : null}
    </div>
  );
}

export function CommitRow({ projectId, seatId, commit, hasUpstream, last }: { projectId: ProjectId; seatId?: SeatId; commit: GitCommitSummary; hasUpstream: boolean; last: boolean }): ReactElement {
  const { t, locale } = useI18n();
  const { relative } = useFormatters();
  const bodyId = useId();
  const [open, setOpen] = useState(false);
  const marker = commitMarker(commit, hasUpstream);
  const when = new Date(commit.authoredAt);
  const fullDate = Number.isNaN(when.getTime()) ? commit.authoredAt : when.toLocaleString(locale);
  const hasSubject = commit.subject.trim().length > 0;
  const subjectLabel = hasSubject ? commit.subject : t("git.commits.noSubject");
  const copy = async (): Promise<void> => {
    try {
      await writeClipboardText(commit.sha);
    } catch {
      showManualCopy(commit.sha);
      return;
    }
    pushToast({ tone: "success", title: t("common.copied") });
  };
  return (
    <li className="relative min-w-0 ps-[18px]" data-commit-sha={commit.shortSha}>
      <span aria-hidden="true" className={cx("absolute start-[8px] w-[2px] bg-gold-deep/25", last ? "top-0 h-[14px]" : "inset-y-0")} />
      <TimelineDot marker={marker} />
      <div className="group flex w-full min-w-0 items-start gap-1 rounded-lg px-1.5 py-1 hover:bg-gold/10 focus-within:bg-gold/10">
        <button type="button" aria-expanded={open} aria-controls={bodyId} onClick={() => setOpen((v) => !v)} className="flex min-w-0 flex-1 flex-col gap-0.5 text-left outline-none">
          <span className={cx("w-full min-w-0 truncate text-[12px]", hasSubject ? "text-ink" : "italic text-ink-muted", commit.isHead ? "font-extrabold" : "font-bold")} title={subjectLabel}>
            {subjectLabel}
          </span>
          <span className="flex w-full min-w-0 items-center gap-1.5 text-[11px] text-ink-muted">
            <span className="flex-none font-mono font-bold text-oak" dir="ltr">{commit.shortSha}</span>
            <span className="min-w-0 truncate">{commit.authorName}</span>
            <span className="flex-none" title={fullDate}>{relative(commit.authoredAt)}</span>
            <RefBadges refs={commit.refs} />
          </span>
        </button>
        <GuildButton
          size="xs"
          variant="ghost"
          iconOnly
          aria-label={t("git.commits.copySha")}
          title={t("git.commits.copySha")}
          onClick={() => void copy()}
          className="flex-none opacity-0 transition-opacity group-hover:opacity-100 group-focus-within:opacity-100 focus-visible:opacity-100 [@media(hover:none)]:opacity-70"
        >
          <Copy />
        </GuildButton>
      </div>
      {open ? <CommitFiles projectId={projectId} seatId={seatId} commit={commit} bodyId={bodyId} /> : null}
    </li>
  );
}

export function SyncPill({ history }: { history: GitCommitHistory }): ReactElement | null {
  const { t } = useI18n();
  if (!history.upstream) return null;
  const inSync = history.ahead === 0 && history.behind === 0;
  const title = inSync
    ? t("git.commits.inSync", { upstream: history.upstream })
    : t("git.commits.syncTitle", { upstream: history.upstream, ahead: history.ahead, behind: history.behind });
  return (
    <span className="flex min-w-0 shrink items-center gap-1" title={title} data-git-sync="">
      {history.ahead > 0 ? (
        <span className="flex-none font-mono text-[11px] font-extrabold text-mint-deep tabular-nums" aria-label={t("git.commits.ahead", { count: history.ahead })}>↑{history.ahead}</span>
      ) : null}
      {history.behind > 0 ? (
        <span className="flex-none font-mono text-[11px] font-extrabold text-sky-deep tabular-nums" aria-label={t("git.commits.behind", { count: history.behind })}>↓{history.behind}</span>
      ) : null}
      <GuildBadge size="sm" tone="sky" icon={<Cloud size={10} strokeWidth={2.5} />} className="min-w-0 max-w-[9rem] shrink text-[10.5px] [&_.pcr-badge-label]:truncate">
        <span dir="ltr">{history.upstream}</span>
      </GuildBadge>
    </span>
  );
}

/** The collapsible Commits list for one checkout (the main one, or a seat's worktree). */
export function GitCommitsSection({ projectId, seatId, refreshKey }: { projectId: ProjectId; seatId?: SeatId; refreshKey: number }): ReactElement {
  const { t } = useI18n();
  const bodyId = useId();
  const [open, setOpenState] = useState(rememberedOpen);
  const setOpen = (next: boolean): void => {
    rememberedOpen = next;
    setOpenState(next);
  };
  const { history, failed, loading, loadingMore, refresh, loadMore } = useGitCommits(projectId, seatId, open, refreshKey);
  const commits = history?.commits ?? [];
  const Chevron = open ? ChevronDown : ChevronRight;
  return (
    <section className="flex flex-col rounded-xl border-2 border-gold/60 bg-parchment-elevated shadow-xs" aria-label={t("git.commits.title")} data-git-commits="">
      <div className={cx("flex min-w-0 items-center gap-1.5 px-2 py-1", open && "border-b border-gold/30")}>
        <button type="button" aria-expanded={open} aria-controls={bodyId} onClick={() => setOpen(!open)} className="flex min-w-0 flex-1 items-center gap-1.5 text-left outline-none">
          <Chevron size={14} strokeWidth={3} aria-hidden="true" className="flex-none text-gold-deep rtl:-scale-x-100" />
          <span className="flex-none text-[12px] font-extrabold text-ink">{t("git.commits.title")}</span>
          {history && history.commits.length > 0 ? (
            <span className="min-w-0 truncate text-[11px] font-bold text-ink-muted tabular-nums">
              {history.hasMore
                ? t("git.commits.countMore", { count: history.commits.length })
                : t(history.commits.length === 1 ? "git.commits.count.one" : "git.commits.count", { count: history.commits.length })}
            </span>
          ) : null}
        </button>
        {history ? <SyncPill history={history} /> : null}
        {open ? (
          <GuildButton size="xs" variant="ghost" iconOnly aria-label={t("changes.refresh")} title={t("changes.refresh")} disabled={loading} onClick={refresh} className="flex-none">
            <RefreshCw className={cx(loading && "animate-spin")} />
          </GuildButton>
        ) : null}
      </div>
      {open ? (
        <div id={bodyId} className="px-1 py-1">
          {history === null ? (
            <p className="py-3 text-center text-[12px] text-ink-muted">{failed ? t("git.commits.failed") : t("common.loading")}</p>
          ) : !history.git ? (
            <p className="py-3 text-center text-[12px] text-ink-muted">{t("changes.noGit")}</p>
          ) : commits.length === 0 ? (
            <p className="py-3 text-center text-[12px] text-ink-muted">{t("git.commits.empty")}</p>
          ) : (
            <>
              <ol className="flex flex-col">
                {commits.map((commit, index) => (
                  <CommitRow
                    key={commit.sha}
                    projectId={projectId}
                    seatId={seatId}
                    commit={commit}
                    hasUpstream={history.upstream !== null}
                    last={index === commits.length - 1 && !history.hasMore}
                  />
                ))}
              </ol>
              {history.hasMore ? (
                <div className="flex justify-center pt-1">
                  <GuildButton size="xs" variant="ghost" disabled={loadingMore || loading} onClick={loadMore}>
                    {loadingMore ? t("common.loading") : t("git.commits.loadMore")}
                  </GuildButton>
                </div>
              ) : null}
            </>
          )}
        </div>
      ) : null}
    </section>
  );
}
