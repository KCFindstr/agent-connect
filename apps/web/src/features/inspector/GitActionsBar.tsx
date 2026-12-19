/**
 * Basic Git actions for uncommitted working-tree views (branch switch/create, stage/unstage,
 * discard with confirmation, and commit). Wired directly to daemon Git actions on desktop.
 */
import type { GitAction, GitBranchInfo, GitPushTarget, ProjectId, SeatId, WorkingTreeChanges, WorkingTreeFile } from "@acr/shared-types";
import { Check, ChevronDown, GitBranch, GitCommitHorizontal, Minus, Plus, RefreshCw, Trash2, Upload } from "lucide-react";
import type { FormEvent, ReactElement } from "react";
import { useCallback, useEffect, useRef, useState } from "react";

import { useI18n } from "../../i18n";
import { toDaemonClientError } from "../../services";
import { findRuntime, useGuildStore } from "../../stores";
import { getClient } from "../../stores/guild/support";
import { GuildButton, GuildModal, GuildPopover, cx, pushToast } from "../../ui";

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

  const handleCreate = async (e: FormEvent): Promise<void> => {
    e.preventDefault();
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
          "inline-flex max-w-[11rem] items-center gap-1 rounded-full border border-gold/60 bg-parchment-elevated px-2 py-0.5 font-mono text-[11.5px] font-bold text-ink transition-colors",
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
          <form onSubmit={(e) => void handleCreate(e)} className="mt-0.5 flex items-center gap-1 border-t border-gold/40 px-1 pt-1.5 pb-0.5">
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

function PushButton({ target, disabled, onRun }: {
  target: GitRepoTarget;
  disabled: boolean;
  onRun: ReturnType<typeof useGitActionRunner>["run"];
}): ReactElement {
  const { t } = useI18n();
  const [preview, setPreview] = useState<GitPushTarget | null>(null);
  const [pending, setPending] = useState(false);
  const prepare = async (): Promise<void> => {
    setPending(true);
    try {
      const result = await getClient().runGitAction({ ...target, action: { kind: "preview_push" } });
      if (!result.push) throw new Error(t("git.actionFailed"));
      setPreview(result.push);
    } catch (error) {
      pushToast({ tone: "danger", title: t("git.actionFailed"), message: toDaemonClientError(error).message });
    } finally {
      setPending(false);
    }
  };
  return (
    <>
      <GuildButton size="xs" variant="ghost" leadingIcon={<Upload size={12} />}
        loading={pending} disabled={disabled || pending} onClick={() => void prepare()}>
        {t("git.push")}
      </GuildButton>
      {preview && (
        <GuildModal open size="sm" tone="sky" title={t("git.pushTitle")}
          onClose={() => setPreview(null)}
          footer={<div className="flex justify-end gap-2">
            <GuildButton size="sm" variant="ghost" onClick={() => setPreview(null)}>{t("common.cancel")}</GuildButton>
            <GuildButton size="sm" variant="gold" disabled={disabled} onClick={() => {
              setPreview(null);
              void onRun({ kind: "push", target: preview }, () => t("git.pushed", { branch: preview.destination }));
            }}>{t("git.push")}</GuildButton>
          </div>}>
          <div className="flex flex-col gap-1.5 text-[13px] text-ink-soft">
            <p className="break-all font-mono font-bold text-ink">{preview.branch} · {preview.commit.slice(0, 8)}</p>
            <p className="break-all font-mono">→ {preview.remote}/{preview.destination}</p>
            <p className="break-all">{preview.repository}</p>
            <p>{t(preview.publish ? "git.publishHint" : "git.pushHint")}</p>
          </div>
        </GuildModal>
      )}
    </>
  );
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
  const files = tree?.files ?? [];
  const hasUnstaged =
    files.some((file) => file.unstaged !== false && (!file.staged || file.unstaged === true)) || Boolean(tree?.truncated);
  const hasStaged = files.some((file) => file.staged === true) || Boolean(tree?.truncated);

  return (
    <div className="flex min-w-0 flex-wrap items-center gap-1.5 text-[12px] text-ink-soft">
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
        <span className="flex-none text-[11.5px] text-ink-muted">
          {tree.truncated
            ? files.length > 0
              ? t("git.filesTruncated", { count: files.length })
              : t("git.listTruncatedShort")
            : t(files.length === 1 ? "changes.files.one" : "changes.files", { count: files.length })}
        </span>
      ) : null}
      <div className="ms-auto flex flex-none items-center gap-1">
        {tree?.git && tree.branch ? (
          <PushButton key={[target.projectId, target.seatId, tree.branch].join(":")}
            target={target} disabled={busy || loading} onRun={onRunAction} />
        ) : null}
        {tree?.git && hasUnstaged ? (
          <GuildButton
            size="xs"
            variant="ghost"
            disabled={busy || loading}
            onClick={() => void onRunAction({ kind: "stage_all" })}
            title={t("git.stageAll")}
          >
            {t("git.stageAll")}
          </GuildButton>
        ) : null}
        {tree?.git && hasStaged ? (
          <GuildButton
            size="xs"
            variant="ghost"
            disabled={busy || loading}
            onClick={() => void onRunAction({ kind: "unstage_all" })}
            title={t("git.unstageAll")}
          >
            {t("git.unstageAll")}
          </GuildButton>
        ) : null}
        <GuildButton
          size="xs"
          variant="ghost"
          iconOnly
          aria-label={t("changes.refresh")}
          title={t("changes.refresh")}
          disabled={loading || busy}
          onClick={onRefresh}
        >
          <RefreshCw className={cx(loading && "animate-spin")} />
        </GuildButton>
      </div>
    </div>
  );
}

export function GitCommitBox({
  tree,
  busy,
  onRunAction,
}: {
  tree: WorkingTreeChanges;
  busy: boolean;
  onRunAction: ReturnType<typeof useGitActionRunner>["run"];
}): ReactElement | null {
  const { t } = useI18n();
  const [message, setMessage] = useState("");
  if (!tree.git || (tree.files.length === 0 && !tree.truncated)) return null;

  const stagedCount = tree.files.filter((file) => file.staged === true).length;
  const mayHaveStaged = stagedCount > 0 || tree.truncated;
  const canCommit = mayHaveStaged && message.trim().length > 0 && !busy;

  const handleSubmit = async (e: FormEvent): Promise<void> => {
    e.preventDefault();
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
      <form onSubmit={(e) => void handleSubmit(e)} className="flex items-center gap-1.5 rounded-xl border border-gold/55 bg-parchment-elevated/80 p-1.5">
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
            className="inline-flex size-5 items-center justify-center rounded text-ink-muted transition-colors hover:bg-mint/20 hover:text-mint-deep focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-sky/50 disabled:opacity-40"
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
            className="inline-flex size-5 items-center justify-center rounded text-ink-muted transition-colors hover:bg-amber/20 hover:text-amber-deep focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-sky/50 disabled:opacity-40"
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
          className="inline-flex size-5 items-center justify-center rounded text-ink-muted transition-colors hover:bg-rose/20 hover:text-rose-deep focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-sky/50 disabled:opacity-40"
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
