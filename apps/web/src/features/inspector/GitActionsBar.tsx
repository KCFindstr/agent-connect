/**
 * Basic Git actions for uncommitted working-tree views (branch switch/create, stage/unstage,
 * discard with confirmation, and commit). Wired directly to daemon Git actions on desktop.
 */
import type { GitAction, GitBranchInfo, ProjectId, SeatId, WorkingTreeChanges, WorkingTreeFile } from "@acr/shared-types";
import { Check, ChevronDown, GitBranch, GitCommitHorizontal, Minus, Plus, RefreshCw, Trash2 } from "lucide-react";
import type { FormEvent, ReactElement } from "react";
import { useCallback, useEffect, useRef, useState } from "react";

import { useI18n } from "../../i18n";
import { toDaemonClientError } from "../../services";
import { getClient } from "../../stores/guild/support";
import { GuildBadge, GuildButton, GuildModal, GuildPopover, cx, pushToast } from "../../ui";

interface GitRepoTarget {
  projectId: ProjectId;
  seatId?: SeatId;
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
        className="w-72"
      >
        <div className="flex flex-col gap-2 p-2">
          <p className="px-1 text-[11px] font-bold uppercase tracking-wide text-ink-muted">{t("git.branch.switchTitle")}</p>
          <div className="flex max-h-44 flex-col gap-0.5 overflow-y-auto">
            {loading ? (
              <p className="px-2 py-2 text-[12px] text-ink-muted">{t("common.loading")}</p>
            ) : branches && branches.length > 0 ? (
              branches.map((item) => (
                <button
                  key={item.name}
                  type="button"
                  disabled={busy || item.isCurrent}
                  onClick={() => {
                    void onCheckout(item.name, false).then((ok) => {
                      if (ok) setOpen(false);
                    });
                  }}
                  className={cx(
                    "flex items-center gap-1.5 rounded-lg px-2 py-1 text-left font-mono text-[12px] transition-colors",
                    item.isCurrent
                      ? "bg-gold/18 font-bold text-ink"
                      : "text-ink-soft hover:bg-vellum hover:text-ink",
                  )}
                >
                  <Check size={12} strokeWidth={2.8} aria-hidden="true" className={cx("flex-none", item.isCurrent ? "text-gold-deep opacity-100" : "opacity-0")} />
                  <span className="min-w-0 flex-1 truncate">{item.name}</span>
                </button>
              ))
            ) : (
              <p className="px-2 py-1.5 text-[12px] text-ink-muted">{branch ?? t("git.branch.detached")}</p>
            )}
          </div>
          <form onSubmit={(e) => void handleCreate(e)} className="flex items-center gap-1 border-t border-gold/40 pt-2">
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
  const hasUnstaged = files.some((file) => file.unstaged !== false && (!file.staged || file.unstaged === true));
  const hasStaged = files.some((file) => file.staged === true);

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
          {t(files.length === 1 ? "changes.files.one" : "changes.files", { count: files.length })}
        </span>
      ) : null}
      <div className="ms-auto flex flex-none items-center gap-1">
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
  if (!tree.git || tree.files.length === 0) return null;

  const stagedCount = tree.files.filter((file) => file.staged === true).length;
  const canCommit = stagedCount > 0 && message.trim().length > 0 && !busy;

  const handleSubmit = async (e: FormEvent): Promise<void> => {
    e.preventDefault();
    if (stagedCount === 0) {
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

  return (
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
        variant={stagedCount > 0 ? "gold" : "ghost"}
        leadingIcon={<GitCommitHorizontal size={13} />}
        disabled={!canCommit}
        title={stagedCount === 0 ? t("git.nothingStaged") : t("git.commit")}
      >
        {busy ? t("git.committing") : stagedCount > 0 ? `${t("git.commit")} (${stagedCount})` : t("git.commit")}
      </GuildButton>
    </form>
  );
}

export function GitFileActionButtons({
  file,
  busy,
  onRunAction,
}: {
  file: WorkingTreeFile;
  busy: boolean;
  onRunAction: ReturnType<typeof useGitActionRunner>["run"];
}): ReactElement {
  const { t } = useI18n();
  const [confirmDiscard, setConfirmDiscard] = useState(false);
  const isStaged = file.staged === true;
  const isUnstaged = file.unstaged !== false && (!isStaged || file.unstaged === true);

  return (
    <>
      <span className="flex flex-none items-center gap-0.5" onClick={(e) => e.stopPropagation()}>
        {isStaged ? (
          <GuildBadge size="sm" tone="mint" className="me-0.5 text-[10px]">
            {t("git.stagedBadge")}
          </GuildBadge>
        ) : null}
        {isUnstaged ? (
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
        ) : null}
        {isStaged ? (
          <button
            type="button"
            disabled={busy}
            aria-label={t("git.unstage")}
            title={t("git.unstage")}
            onClick={() => void onRunAction({ kind: "unstage_files", paths: [file.path] })}
            className="inline-flex size-5 items-center justify-center rounded text-ink-muted transition-colors hover:bg-amber/20 hover:text-amber-deep focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-sky/50 disabled:opacity-40"
          >
            <Minus size={12} strokeWidth={2.8} aria-hidden="true" />
          </button>
        ) : null}
        <button
          type="button"
          disabled={busy}
          aria-label={t("git.discard")}
          title={t("git.discard")}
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
        title={t("git.discardTitle")}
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
                void onRunAction({ kind: "discard_files", paths: [file.path] }).then((ok) => {
                  if (ok) setConfirmDiscard(false);
                });
              }}
            >
              {t("git.discardConfirm")}
            </GuildButton>
          </div>
        }
      >
        <p className="text-[13px] leading-relaxed text-ink-soft">
          {t("git.discardBody", { path: file.path })}
        </p>
      </GuildModal>
    </>
  );
}
