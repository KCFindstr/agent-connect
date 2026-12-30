/**
 * Basic Git actions for uncommitted working-tree views (branch switch/create, stage/unstage,
 * discard with confirmation, push, and commit). The header keeps the branch and file count on the left and
 * a VS Code style Refresh + `⋯` menu on the right. Wired directly to daemon Git actions on desktop.
 */
import type { GitAction, GitBranchInfo, GitPushTarget, ProjectId, SeatId, WorkingTreeChanges, WorkingTreeFile } from "@acr/shared-types";
import { Check, ChevronDown, GitBranch, GitCommitHorizontal, Minus, MoreHorizontal, Plus, RefreshCw, Trash2, Upload, type LucideIcon } from "lucide-react";
import type { ReactElement } from "react";
import { useCallback, useEffect, useRef, useState } from "react";

import { useImeGuard, useKeptText } from "../../hooks";
import type { TranslateFn } from "../../i18n";
import { useI18n } from "../../i18n";
import { toDaemonClientError } from "../../services";
import { findRuntime, useGuildStore } from "../../stores";
import { getClient } from "../../stores/guild/support";
import type { GuildMenuEntry } from "../../ui";
import { GuildButton, GuildMenu, GuildModal, GuildPopover, cx, pushToast } from "../../ui";

export type WorkingTreeChangeScope = "staged" | "unstaged";

export interface WorkingTreeScopedFile {
  file: WorkingTreeFile;
  scope: WorkingTreeChangeScope;
  status: WorkingTreeFile["status"];
  oldPath: string | null;
  additions: number;
  deletions: number;
  binary: boolean;
  hasBothScopes: boolean;
}

/** Splits uncommitted files into staged and unstaged lists; a file with both appears in each with its own stats. */
export function splitWorkingTreeFiles(files: readonly WorkingTreeFile[]): {
  staged: WorkingTreeScopedFile[];
  unstaged: WorkingTreeScopedFile[];
} {
  const staged: WorkingTreeScopedFile[] = [];
  const unstaged: WorkingTreeScopedFile[] = [];
  for (const file of files) {
    const isStaged = file.staged === true;
    const isUnstaged = file.unstaged !== false && (!isStaged || file.unstaged === true);
    const hasBothScopes = isStaged && isUnstaged;
    if (isStaged) {
      const side = file.stagedChange;
      staged.push({
        file,
        scope: "staged",
        status: side?.status ?? file.status,
        oldPath: side ? side.oldPath : file.oldPath,
        additions: side ? side.additions : file.additions,
        deletions: side ? side.deletions : file.deletions,
        binary: side ? side.binary : file.binary,
        hasBothScopes,
      });
    }
    if (isUnstaged) {
      const side = file.unstagedChange;
      unstaged.push({
        file,
        scope: "unstaged",
        status: side?.status ?? file.status,
        oldPath: side ? side.oldPath : file.oldPath,
        additions: side ? side.additions : file.additions,
        deletions: side ? side.deletions : file.deletions,
        binary: side ? side.binary : file.binary,
        hasBothScopes,
      });
    }
  }
  return { staged, unstaged };
}

interface GitRepoTarget {
  projectId: ProjectId;
  seatId?: SeatId;
}

type WorkingTreeChangeListener = (checkoutKey: string) => void;
const workingTreeChangeListeners = new Set<WorkingTreeChangeListener>();

/** Effective checkout key: isolated seat worktrees keep their own key; shared seats share `projectId`. */
export function workingTreeCheckoutKey(projectId: ProjectId, seatId?: SeatId): string {
  if (!seatId) return projectId;
  return findRuntime(useGuildStore.getState().snapshot, seatId)?.workspace?.kind === "worktree"
    ? `${projectId}\u0000${seatId}`
    : projectId;
}

/** Notify mounted working-tree views sharing `(projectId, seatId)`'s checkout that Git state changed. */
export function notifyWorkingTreeChanged(projectId: ProjectId, seatId?: SeatId): void {
  const key = workingTreeCheckoutKey(projectId, seatId);
  for (const listener of workingTreeChangeListeners) listener(key);
}

/** Subscribe to working-tree mutations triggered from any pane (DiffViewerPane, Inspector, Changes). */
export function subscribeWorkingTreeChanged(listener: WorkingTreeChangeListener): () => void {
  workingTreeChangeListeners.add(listener);
  return () => {
    workingTreeChangeListeners.delete(listener);
  };
}

export function useGitActionRunner(target: GitRepoTarget, onMutated: () => void) {
  const { t } = useI18n();
  const [busy, setBusy] = useState(false);

  const run = useCallback(
    async (action: GitAction, successToast?: (res: { commitSha: string | null; branch: string | null }) => string | null): Promise<boolean> => {
      if (busy) return false;
      setBusy(true);
      try {
        const res = await getClient().runGitAction({
          projectId: target.projectId,
          ...(target.seatId ? { seatId: target.seatId } : {}),
          action,
        });
        const title = successToast ? successToast(res) : null;
        if (title) pushToast({ tone: "success", title });
        notifyWorkingTreeChanged(target.projectId, target.seatId);
        onMutated();
        return true;
      } catch (caught: unknown) {
        const err = toDaemonClientError(caught);
        pushToast({ tone: "danger", title: t("git.actionFailed"), message: err.message });
        return false;
      } finally {
        setBusy(false);
      }
    },
    [busy, onMutated, t, target.projectId, target.seatId],
  );

  return { busy, run };
}

export function GitBranchPicker({
  target,
  branch,
  busy,
  onCheckout,
}: {
  target: GitRepoTarget;
  branch: string | null;
  busy: boolean;
  onCheckout: (name: string, create: boolean) => Promise<boolean>;
}): ReactElement {
  const { t } = useI18n();
  const anchorRef = useRef<HTMLButtonElement>(null);
  const [open, setOpen] = useState(false);
  const [branches, setBranches] = useState<GitBranchInfo[] | null>(null);
  const [loading, setLoading] = useState(false);
  const [newBranch, setNewBranch] = useState("");
  const ime = useImeGuard();

  useEffect(() => {
    if (!open) return undefined;
    let cancelled = false;
    setLoading(true);
    void getClient()
      .listGitBranches(target.seatId ? { projectId: target.projectId, seatId: target.seatId } : { projectId: target.projectId })
      .then((list) => {
        if (!cancelled) setBranches(list);
      })
      .catch(() => {
        if (!cancelled) setBranches([]);
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [open, target.projectId, target.seatId]);

  const handleCreate = async (): Promise<void> => {
    const trimmed = newBranch.trim();
    if (!trimmed) return;
    const ok = await onCheckout(trimmed, true);
    if (ok) {
      setNewBranch("");
      setOpen(false);
    }
  };

  return (
    <>
      <button
        ref={anchorRef}
        type="button"
        disabled={busy}
        onClick={() => setOpen((v) => !v)}
        title={t("git.branch.switchTitle")}
        className={cx(
          "inline-flex max-w-[11rem] min-w-0 items-center gap-1 rounded-pill border border-gold/60 bg-parchment-elevated px-2 py-0.5 font-mono text-[11.5px] font-bold text-ink transition-colors",
          "hover:border-gold-deep hover:bg-vellum focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-sky/50",
          busy && "opacity-60",
        )}
      >
        <GitBranch size={12} strokeWidth={2.4} aria-hidden="true" className="flex-none text-oak" />
        <span className="min-w-0 truncate">{branch ?? t("git.branch.detached")}</span>
        <ChevronDown size={11} strokeWidth={2.6} aria-hidden="true" className="flex-none text-ink-muted" />
      </button>
      <GuildPopover
        open={open}
        onClose={() => setOpen(false)}
        anchorRef={anchorRef}
        label={t("git.branch.switchTitle")}
        className="w-64"
      >
        <div className="flex flex-col gap-1">
          <p className="pcr-menu-title">{t("git.branch.switchTitle")}</p>
          <div className="flex max-h-44 flex-col gap-px overflow-y-auto">
            {loading ? (
              <p className="px-2 py-1.5 text-[12px] text-ink-muted">{t("common.loading")}</p>
            ) : branches && branches.length > 0 ? (
              branches.map((item) => (
                <button
                  key={item.name}
                  type="button"
                  role="menuitemradio"
                  aria-checked={item.isCurrent}
                  disabled={busy || item.isCurrent}
                  onClick={() => {
                    void onCheckout(item.name, false).then((ok) => {
                      if (ok) setOpen(false);
                    });
                  }}
                  className="pcr-menu-item font-mono"
                >
                  <Check size={12} strokeWidth={2.8} aria-hidden="true" className={cx("flex-none", item.isCurrent ? "text-gold-deep opacity-100" : "opacity-0")} />
                  <span className="min-w-0 flex-1 truncate">{item.name}</span>
                </button>
              ))
            ) : (
              <p className="px-2 py-1 text-[12px] text-ink-muted">{branch ?? t("git.branch.detached")}</p>
            )}
          </div>
          <form {...ime.compositionHandlers} onSubmit={ime.guardSubmit(() => void handleCreate())} className="mt-0.5 flex items-center gap-1 border-t border-gold/40 px-1 pt-1.5 pb-0.5">
            <input
              type="text"
              value={newBranch}
              onChange={(e) => setNewBranch(e.target.value)}
              placeholder={t("git.branch.newPlaceholder")}
              className="min-w-0 flex-1 rounded-lg border border-gold/60 bg-parchment px-2 py-1 font-mono text-[11.5px] text-ink placeholder:text-ink-muted focus:border-sky focus:outline-none"
            />
            <GuildButton type="submit" size="xs" variant="gold" disabled={busy || !newBranch.trim()}>
              {t("git.branch.create")}
            </GuildButton>
          </form>
        </div>
      </GuildPopover>
    </>
  );
}

/**
 * Settles `request` only while `generation` is still `current()`: a reply (or failure) that belongs to an older
 * checkout, branch, or preview is dropped silently. Returns whether the outcome was applied.
 */
/** Starts a request on a microtask so a synchronous throw (e.g. a queue refusal) rejects the promise instead of escaping. */
export function deferredRequest<T>(start: () => Promise<T>): Promise<T> {
  return Promise.resolve().then(start);
}

export async function settleFenced<T>(
  generation: number,
  current: () => number,
  request: Promise<T>,
  onValue: (value: T) => void,
  onError: (error: unknown) => void,
): Promise<boolean> {
  let outcome: { ok: true; value: T } | { ok: false; error: unknown };
  try {
    outcome = { ok: true, value: await request };
  } catch (error) {
    outcome = { ok: false, error };
  }
  if (generation !== current()) return false;
  if (outcome.ok) onValue(outcome.value);
  else onError(outcome.error);
  return true;
}

/**
 * Push flow shared by every entry point: `preview_push` first, then a confirmation modal that names the exact
 * branch, commit, and remote before `{ kind: "push", target }` runs. The caller renders `modal` once.
 */
export function useGitPushFlow(
  target: GitRepoTarget,
  disabled: boolean,
  onRun: ReturnType<typeof useGitActionRunner>["run"],
  resetKey: string,
): { preparing: boolean; prepare: () => void; modal: ReactElement | null } {
  const { t } = useI18n();
  const [preview, setPreview] = useState<GitPushTarget | null>(null);
  const [preparing, setPreparing] = useState(false);
  const requestGenRef = useRef(0);
  const { projectId, seatId } = target;

  // A different checkout or branch never confirms a push prepared for the previous one, and a preview still in
  // flight for the previous one is fenced off by the generation bump.
  useEffect(() => {
    requestGenRef.current += 1;
    setPreview(null);
    setPreparing(false);
  }, [resetKey]);

  const prepare = useCallback((): void => {
    if (preparing) return;
    requestGenRef.current += 1;
    const generation = requestGenRef.current;
    setPreparing(true);
    const request = deferredRequest(() =>
      getClient().runGitAction({ projectId, ...(seatId ? { seatId } : {}), action: { kind: "preview_push" } }),
    ).then((result) => {
      if (!result.push) throw new Error(t("git.actionFailed"));
      return result.push;
    });
    void settleFenced(
      generation,
      () => requestGenRef.current,
      request,
      setPreview,
      (error) => pushToast({ tone: "danger", title: t("git.actionFailed"), message: toDaemonClientError(error).message }),
    ).then((applied) => {
      if (applied) setPreparing(false);
    });
  }, [preparing, projectId, seatId, t]);

  const modal = preview ? (
    <GuildModal
      open
      size="sm"
      tone="sky"
      title={t("git.pushTitle")}
      onClose={() => setPreview(null)}
      footer={
        <div className="flex justify-end gap-2">
          <GuildButton size="sm" variant="ghost" onClick={() => setPreview(null)}>{t("common.cancel")}</GuildButton>
          <GuildButton
            size="sm"
            variant="gold"
            leadingIcon={<Upload size={13} />}
            disabled={disabled}
            onClick={() => {
              setPreview(null);
              void onRun({ kind: "push", target: preview }, () => t("git.pushed", { branch: preview.destination }));
            }}
          >
            {t("git.push")}
          </GuildButton>
        </div>
      }
    >
      <div className="flex flex-col gap-1.5 text-[13px] text-ink-soft">
        <p className="break-all font-mono font-bold text-ink">{preview.branch} · {preview.commit.slice(0, 8)}</p>
        <p className="break-all font-mono">→ {preview.remote}/{preview.destination}</p>
        <p className="break-all">{preview.repository}</p>
        <p>{t(preview.publish ? "git.publishHint" : "git.pushHint")}</p>
      </div>
    </GuildModal>
  ) : null;

  return { preparing, prepare, modal };
}

/** Unique unstaged paths of a working tree (what "Discard all unstaged changes" reverts). */
export function unstagedPaths(files: readonly WorkingTreeFile[]): string[] {
  return [...new Set(splitWorkingTreeFiles(files).unstaged.map((entry) => entry.file.path))];
}

/** Whether any unstaged entry is a merge conflict; the daemon refuses a bulk unstaged discard that includes one. */
export function hasConflictedUnstaged(files: readonly WorkingTreeFile[]): boolean {
  return splitWorkingTreeFiles(files).unstaged.some((entry) => entry.status === "conflicted" || entry.file.status === "conflicted");
}

/** The exact list a "Discard all" confirmation was opened for, and the checkout it belongs to. */
export interface PendingBulkDiscard {
  resetKey: string;
  paths: readonly string[];
}

/** A confirmation stays valid only for the same checkout and branch and exactly the same set of paths. */
export function pendingDiscardStillValid(pending: PendingBulkDiscard, resetKey: string, paths: readonly string[]): boolean {
  if (pending.resetKey !== resetKey || pending.paths.length !== paths.length) return false;
  const current = new Set(paths);
  return current.size === paths.length && pending.paths.every((path) => current.has(path));
}

/** Whether a "Discard all" confirmation may still run: never on a truncated or conflicted tree, else as above. */
export function pendingDiscardConfirmable(
  pending: PendingBulkDiscard | null,
  resetKey: string,
  state: { truncated: boolean; conflicted: boolean; paths: readonly string[] },
): pending is PendingBulkDiscard {
  return pending !== null && !state.truncated && !state.conflicted && pendingDiscardStillValid(pending, resetKey, state.paths);
}

export interface GitWorkingTreeMenuState {
  git: boolean;
  branch: string | null;
  hasStaged: boolean;
  hasUnstaged: boolean;
  /** Paths "Discard all" may revert; empty when there are none, the list is truncated, or a file is conflicted. */
  discardPaths: readonly string[];
  truncated: boolean;
  /** A conflicted unstaged file blocks "Discard all" until it is resolved. */
  conflicted: boolean;
  busy: boolean;
  preparingPush: boolean;
}

export interface GitWorkingTreeMenuHandlers {
  onStageAll: () => void;
  onUnstageAll: () => void;
  onDiscardAll: () => void;
  onPush: () => void;
  onRefresh: () => void;
}

/** VS Code Source Control style `⋯` menu: Changes, then Branch & remote. Pure so it can be tested on its own. */
export function gitWorkingTreeMenuItems(t: TranslateFn, state: GitWorkingTreeMenuState, handlers: GitWorkingTreeMenuHandlers): GuildMenuEntry[] {
  const icon = (Icon: LucideIcon): ReactElement => <Icon size={13} strokeWidth={2.3} className="text-oak" />;
  const items: GuildMenuEntry[] = [];
  if (state.git) {
    items.push(
      { kind: "title", id: "changes", label: t("git.menu.changes") },
      { id: "stageAll", label: t("git.stageAll"), icon: icon(Plus), disabled: state.busy || !state.hasUnstaged, onSelect: handlers.onStageAll },
      { id: "unstageAll", label: t("git.unstageAll"), icon: icon(Minus), disabled: state.busy || !state.hasStaged, onSelect: handlers.onUnstageAll },
      {
        id: "discardAll",
        label: t("git.discardAllUnstaged"),
        icon: <Trash2 size={13} strokeWidth={2.3} />,
        danger: true,
        disabled: state.busy || state.conflicted || state.discardPaths.length === 0,
        title: state.truncated ? t("git.discardAllTruncated") : state.conflicted ? t("git.discardAllConflicted") : undefined,
        onSelect: handlers.onDiscardAll,
      },
      { kind: "separator", id: "sep-remote" },
      { kind: "title", id: "remote", label: t("git.menu.remote") },
      {
        id: "push",
        label: t("git.pushEllipsis"),
        icon: icon(Upload),
        disabled: state.busy || state.preparingPush || !state.branch,
        title: state.branch ? undefined : t("git.pushNoBranch"),
        onSelect: handlers.onPush,
      },
    );
  }
  items.push({ id: "refresh", label: t("changes.refresh"), icon: icon(RefreshCw), disabled: state.busy, onSelect: handlers.onRefresh });
  return items;
}

export function GitWorkingTreeHeader({
  target,
  tree,
  loading,
  busy,
  onRefresh,
  onRunAction,
  leading,
}: {
  target: GitRepoTarget;
  tree: WorkingTreeChanges | null;
  loading: boolean;
  busy: boolean;
  onRefresh: () => void;
  onRunAction: ReturnType<typeof useGitActionRunner>["run"];
  leading?: ReactElement;
}): ReactElement {
  const { t } = useI18n();
  const menuRef = useRef<HTMLButtonElement>(null);
  const [menuOpen, setMenuOpen] = useState(false);
  const [pendingDiscard, setPendingDiscard] = useState<PendingBulkDiscard | null>(null);
  const [discarding, setDiscarding] = useState(false);
  const files = tree?.files ?? [];
  const truncated = Boolean(tree?.truncated);
  const conflicted = hasConflictedUnstaged(files);
  const discardable = unstagedPaths(files);
  const discardPaths = truncated || conflicted ? [] : discardable;
  const hasUnstaged = discardable.length > 0 || truncated;
  const hasStaged = files.some((file) => file.staged === true) || truncated;
  const blocked = busy || loading;
  const resetKey = [target.projectId, target.seatId, tree?.branch].join(":");
  const push = useGitPushFlow(target, blocked, onRunAction, resetKey);

  // The confirmation only ever deletes what the user reviewed: a new checkout or branch, or any change to the
  // discardable paths, closes it and asks them to open it again. The render-time check also disables the confirm
  // button before this passive effect runs, so a click in between can never submit stale paths.
  const discardStillValid = pendingDiscardConfirmable(pendingDiscard, resetKey, { truncated, conflicted, paths: discardPaths });
  useEffect(() => {
    if (!pendingDiscard || discarding || discardStillValid) return;
    setPendingDiscard(null);
    pushToast({ tone: "warning", title: t("git.discardAllStale") });
  }, [discardStillValid, discarding, pendingDiscard, t]);

  const items = gitWorkingTreeMenuItems(
    t,
    {
      git: Boolean(tree?.git),
      branch: tree?.branch ?? null,
      hasStaged,
      hasUnstaged,
      discardPaths,
      truncated,
      conflicted,
      busy: blocked,
      preparingPush: push.preparing,
    },
    {
      onStageAll: () => void onRunAction({ kind: "stage_all" }),
      onUnstageAll: () => void onRunAction({ kind: "unstage_all" }),
      onDiscardAll: () => {
        if (discardPaths.length > 0) setPendingDiscard({ resetKey, paths: discardPaths });
      },
      onPush: push.prepare,
      onRefresh,
    },
  );

  return (
    <div className="flex min-w-0 items-center gap-1.5 text-[12px] text-ink-soft">
      {leading}
      {tree?.git ? (
        <GitBranchPicker
          target={target}
          branch={tree.branch}
          busy={busy}
          onCheckout={(name, create) => onRunAction({ kind: "checkout_branch", name, create })}
        />
      ) : null}
      {tree ? (
        <span className="flex-none whitespace-nowrap text-[11.5px] text-ink-muted">
          {tree.truncated
            ? files.length > 0
              ? t("git.filesTruncated", { count: files.length })
              : t("git.listTruncatedShort")
            : t(files.length === 1 ? "changes.files.one" : "changes.files", { count: files.length })}
        </span>
      ) : null}
      <div className="ms-auto flex flex-none items-center gap-0.5">
        <GuildButton
          size="xs"
          variant="ghost"
          iconOnly
          aria-label={t("changes.refresh")}
          title={t("changes.refresh")}
          disabled={blocked}
          onClick={onRefresh}
        >
          <RefreshCw className={cx(loading && "animate-spin")} />
        </GuildButton>
        {tree?.git ? (
          <>
            <GuildButton
              ref={menuRef}
              size="xs"
              variant="ghost"
              iconOnly
              loading={push.preparing}
              aria-haspopup="menu"
              aria-expanded={menuOpen}
              aria-label={t("git.moreActions")}
              title={t("git.moreActions")}
              onClick={() => setMenuOpen((open) => !open)}
            >
              <MoreHorizontal />
            </GuildButton>
            <GuildMenu
              open={menuOpen}
              onClose={() => setMenuOpen(false)}
              anchorRef={menuRef}
              align="end"
              label={t("git.moreActions")}
              className="w-60"
              restoreFocusOnSelect
              items={items}
            />
          </>
        ) : null}
      </div>
      {push.modal}
      {pendingDiscard ? (
        <GuildModal
          open
          onClose={() => setPendingDiscard(null)}
          size="sm"
          tone="rose"
          title={t("git.discardAllUnstagedTitle")}
          footer={
            <div className="flex justify-end gap-2">
              <GuildButton size="sm" variant="ghost" onClick={() => setPendingDiscard(null)}>
                {t("git.discardCancel")}
              </GuildButton>
              <GuildButton
                size="sm"
                variant="rose"
                leadingIcon={<Trash2 size={13} />}
                disabled={blocked || discarding || !discardStillValid}
                onClick={() => {
                  if (!discardStillValid || !pendingDiscard) return;
                  const reviewed = pendingDiscard;
                  setDiscarding(true);
                  void onRunAction({ kind: "discard_files", paths: [...reviewed.paths], scope: "unstaged" }).then((ok) => {
                    if (ok) setPendingDiscard(null);
                    setDiscarding(false);
                  });
                }}
              >
                {t("git.discardAllUnstagedConfirm")}
              </GuildButton>
            </div>
          }
        >
          <p className="text-[13px] leading-relaxed text-ink-soft">
            {t(pendingDiscard.paths.length === 1 ? "git.discardAllUnstagedBody.one" : "git.discardAllUnstagedBody", { count: pendingDiscard.paths.length })}
          </p>
        </GuildModal>
      ) : null}
    </div>
  );
}

export function GitCommitBox({
  checkoutKey,
  tree,
  busy,
  onRunAction,
}: {
  /** The folder being committed; its message stays while the view changes. */
  checkoutKey: string;
  tree: WorkingTreeChanges;
  busy: boolean;
  onRunAction: ReturnType<typeof useGitActionRunner>["run"];
}): ReactElement | null {
  const { t } = useI18n();
  const [message, setMessage] = useKeptText(`commit:${checkoutKey}`);
  const ime = useImeGuard();
  if (!tree.git || (tree.files.length === 0 && !tree.truncated)) return null;

  const stagedCount = tree.files.filter((file) => file.staged === true).length;
  const mayHaveStaged = stagedCount > 0 || tree.truncated;
  const canCommit = mayHaveStaged && message.trim().length > 0 && !busy;

  const handleSubmit = async (): Promise<void> => {
    if (!mayHaveStaged) {
      pushToast({ tone: "warning", title: t("git.nothingStaged") });
      return;
    }
    const trimmed = message.trim();
    if (!trimmed) return;
    const ok = await onRunAction({ kind: "commit", message: trimmed }, (res) =>
      t("git.committed", { sha: res.commitSha ?? "" }),
    );
    if (ok) setMessage("");
  };

  const commitLabel = busy
    ? t("git.committing")
    : tree.truncated
      ? t("git.commitStaged")
      : stagedCount > 0
        ? `${t("git.commit")} (${stagedCount})`
        : t("git.commit");

  return (
    <div className="flex flex-col gap-1">
      <form {...ime.compositionHandlers} onSubmit={ime.guardSubmit(() => void handleSubmit())} className="flex items-center gap-1.5 rounded-xl border border-gold/55 bg-parchment-elevated/80 p-1.5">
        <input
          type="text"
          value={message}
          disabled={busy}
          onChange={(e) => setMessage(e.target.value)}
          placeholder={t("git.commitPlaceholder")}
          className="min-w-0 flex-1 rounded-lg border border-gold/50 bg-parchment px-2 py-1 text-[12px] text-ink placeholder:text-ink-muted focus:border-sky focus:outline-none"
        />
        <GuildButton
          type="submit"
          size="xs"
          variant={mayHaveStaged ? "gold" : "ghost"}
          leadingIcon={<GitCommitHorizontal size={13} />}
          disabled={!canCommit}
          title={!mayHaveStaged ? t("git.nothingStaged") : tree.truncated ? t("git.truncatedCommitWarning") : t("git.commit")}
        >
          {commitLabel}
        </GuildButton>
      </form>
      {tree.truncated ? <p className="px-1 text-[11px] text-amber-deep">{t("git.truncatedCommitWarning")}</p> : null}
    </div>
  );
}

export function GitFileActionButtons({
  file,
  scope,
  status,
  oldPath,
  hasBothScopes,
  busy,
  onRunAction,
}: {
  file: WorkingTreeFile;
  scope: WorkingTreeChangeScope;
  status?: WorkingTreeFile["status"];
  oldPath?: string | null;
  hasBothScopes?: boolean;
  busy: boolean;
  onRunAction: ReturnType<typeof useGitActionRunner>["run"];
}): ReactElement {
  const { t } = useI18n();
  const [confirmDiscard, setConfirmDiscard] = useState(false);
  const effectiveStatus = status ?? file.status;
  const effectiveOldPath = oldPath ?? file.oldPath;
  const hasBoth = hasBothScopes ?? (file.staged === true && file.unstaged === true);
  const isStagedRow = scope === "staged";
  const discardScope = isStagedRow ? "all" : "unstaged";

  const discardAriaLabel = isStagedRow ? t("git.discardAll") : t("git.discardUnstaged");
  const discardTitle = isStagedRow ? t("git.discardAllTitle") : t("git.discardUnstagedTitle");
  const discardConfirm = isStagedRow ? t("git.discardAllConfirm") : t("git.discardUnstagedConfirm");
  const discardBody = isStagedRow
    ? t("git.discardAllBody", { path: file.path })
    : effectiveStatus === "untracked"
      ? t(hasBoth ? "git.discardUntrackedKeepStagedBody" : "git.discardUntrackedBody", { path: file.path })
      : t(hasBoth ? "git.discardUnstagedKeepStagedBody" : "git.discardUnstagedBody", { path: file.path });

  const unstagePaths =
    effectiveOldPath && effectiveOldPath !== file.path ? [file.path, effectiveOldPath] : [file.path];

  return (
    <>
      <span className="flex flex-none items-center gap-0.5" onClick={(e) => e.stopPropagation()}>
        {!isStagedRow ? (
          <button
            type="button"
            disabled={busy}
            aria-label={t("git.stage")}
            title={t("git.stage")}
            onClick={() => void onRunAction({ kind: "stage_files", paths: [file.path] })}
            className="inline-flex size-5 items-center justify-center rounded-sm text-ink-muted transition-colors hover:bg-mint/20 hover:text-mint-deep focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-sky/50 disabled:opacity-40"
          >
            <Plus size={12} strokeWidth={2.8} aria-hidden="true" />
          </button>
        ) : (
          <button
            type="button"
            disabled={busy}
            aria-label={t("git.unstage")}
            title={t("git.unstage")}
            onClick={() => void onRunAction({ kind: "unstage_files", paths: unstagePaths })}
            className="inline-flex size-5 items-center justify-center rounded-sm text-ink-muted transition-colors hover:bg-amber/20 hover:text-amber-deep focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-sky/50 disabled:opacity-40"
          >
            <Minus size={12} strokeWidth={2.8} aria-hidden="true" />
          </button>
        )}
        <button
          type="button"
          disabled={busy}
          aria-label={discardAriaLabel}
          title={discardAriaLabel}
          onClick={() => setConfirmDiscard(true)}
          className="inline-flex size-5 items-center justify-center rounded-sm text-ink-muted transition-colors hover:bg-rose/20 hover:text-rose-deep focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-sky/50 disabled:opacity-40"
        >
          <Trash2 size={11.5} strokeWidth={2.4} aria-hidden="true" />
        </button>
      </span>
      <GuildModal
        open={confirmDiscard}
        onClose={() => setConfirmDiscard(false)}
        size="sm"
        tone="rose"
        title={discardTitle}
        footer={
          <div className="flex justify-end gap-2">
            <GuildButton size="sm" variant="ghost" onClick={() => setConfirmDiscard(false)}>
              {t("git.discardCancel")}
            </GuildButton>
            <GuildButton
              size="sm"
              variant="rose"
              disabled={busy}
              onClick={() => {
                void onRunAction({ kind: "discard_files", paths: [file.path], scope: discardScope }).then((ok) => {
                  if (ok) setConfirmDiscard(false);
                });
              }}
            >
              {discardConfirm}
            </GuildButton>
          </div>
        }
      >
        <p className="text-[13px] leading-relaxed text-ink-soft">{discardBody}</p>
      </GuildModal>
    </>
  );
}
