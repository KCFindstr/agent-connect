/** Separate copies of the repository this app made so two agents can write at the same time, how to remove one, and the
 * "Use worktrees" switch; off, agents share the folder and take turns instead. */
import type { ProjectPod, ProjectWorktree, SeatId } from "@acr/shared-types";
import { BrushCleaning, ClipboardCopy, GitBranch, RefreshCw, Trash2 } from "lucide-react";
import type { ReactElement } from "react";
import { useId, useState } from "react";

import { useI18n } from "../../i18n";
import { findRuntime, parkedCli, useGuildStore, useOpenClis, useRuntime } from "../../stores";
import { getClient, reportError } from "../../stores/guild/support";
import { GuildBadge, GuildButton, GuildToggle, pushToast } from "../../ui";
import { copyToClipboard } from "../shared/clipboard";
import { useFormatters } from "../shared/format";
import { ReleaseCliNote } from "../shared/ReleaseCliNote";
import { useClientQuery } from "../shared/useClientQuery";
import { ShowcaseSection } from "./ShowcaseSection";

/** True when removing would lose something, or when that could not be checked. */
function holdsWork(tree: ProjectWorktree): boolean {
  return tree.dirty !== false || tree.unmergedCommits !== 0;
}

/** With `inUse` false as well, matches daemon `prune_clean_worktrees`: idle, clean, and fully merged. */
function isClean(tree: ProjectWorktree): boolean {
  return tree.dirty === false && tree.unmergedCommits === 0;
}

/** Agents whose open CLI is all that keeps a clean worktree from being pruned. */
function heldSeats(trees: readonly ProjectWorktree[]): SeatId[] {
  return [...new Set(trees.filter((tree) => tree.inUse && isClean(tree)).map(({ seatId }) => seatId))];
}

function WorktreeRow({ tree, onRemoved }: { tree: ProjectWorktree; onRemoved: () => void }): ReactElement {
  const { t } = useI18n();
  const titleId = useId();
  const pathActions = useGuildStore((state) => state.capabilities.workspacePathActions);
  const { relative } = useFormatters();
  const [asking, setAsking] = useState(false);
  const [confirmDiscard, setConfirmDiscard] = useState(false);
  const [busy, setBusy] = useState(false);
  const workspace = useRuntime(tree.seatId)?.workspace;
  // The list is as old as its last load, and the agent may have started here since.
  const worksHere = tree.inUse || (workspace?.kind === "worktree" && workspace.branch === tree.branch);
  const clis = useOpenClis(worksHere ? [tree.seatId] : []);
  const releaseIdleClis = useGuildStore((state) => state.releaseIdleClis);
  // Held only by the CLI its agent keeps open, which can be closed first.
  const resting = clis.idle.length > 0;
  const working = clis.busy.length > 0;
  const held = working || (tree.inUse && !resting);
  const risky = holdsWork(tree);
  const dirty = !tree.missing && tree.dirty !== false;
  const mayDeleteBranch = tree.branch.startsWith("acr/") && (tree.unmergedCommits === 0 || tree.unmergedCommits === null);
  const askKey = dirty
    ? (mayDeleteBranch ? "showcase.worktrees.askDirtyManaged" : "showcase.worktrees.askRisky")
    : risky
      ? "showcase.worktrees.askUnmerged"
      : mayDeleteBranch
        ? "showcase.worktrees.askManaged"
        : "showcase.worktrees.ask";

  const remove = async (): Promise<void> => {
    if (working || (dirty && !confirmDiscard)) return;
    setBusy(true);
    try {
      if (resting && !(await releaseIdleClis([tree.seatId]))) return;
      await getClient().removeWorktree({
        worktreeId: tree.worktreeId,
        expectedHead: tree.headOid,
        discard: risky,
        expectedDirty: tree.dirty,
        expectedContentsToken: tree.contentsToken,
        expectedUnmergedCommits: tree.unmergedCommits,
      });
      setConfirmDiscard(false);
      setAsking(false);
    } catch (error) {
      reportError(error);
    } finally {
      setBusy(false);
      onRemoved();
    }
  };

  return (
    <li className="flex min-w-0 flex-col gap-1.5 rounded-xl border-2 border-gold/40 bg-parchment-elevated px-2.5 py-2">
      <div className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1">
        <span className="flex min-w-0 items-center gap-1 font-mono text-[12.5px] font-bold text-ink">
          <GitBranch size={13} aria-hidden="true" className="flex-none text-ink-muted" />
          <span className="truncate" title={tree.branch}>{tree.branch}</span>
        </span>
        {held ? <GuildBadge size="sm" tone="sky">{t("showcase.worktrees.inUse")}</GuildBadge> : null}
        {tree.missing ? <GuildBadge size="sm" tone="rose">{t("showcase.worktrees.missing")}</GuildBadge> : null}
        {!tree.missing && tree.dirty ? <GuildBadge size="sm" tone="gold">{t("showcase.worktrees.dirty")}</GuildBadge> : null}
        {!tree.missing && tree.unmergedCommits !== null && tree.unmergedCommits > 0 ? (
          <GuildBadge size="sm" tone="gold">{t("showcase.worktrees.commits", { count: tree.unmergedCommits })}</GuildBadge>
        ) : null}
        <span className="ms-auto text-[11.5px] text-ink-muted">{relative(tree.createdAt)}</span>
      </div>
      <div className="flex min-w-0 items-end gap-1">
        <p className="min-w-0 flex-1 text-[12px] leading-snug text-ink-soft">
          {t("showcase.worktrees.owner", { name: tree.seatName ?? t("showcase.worktrees.ownerGone") })}
          <span className="block truncate font-mono text-[11.5px] text-ink-muted" title={tree.displayPath}>{tree.displayPath}</span>
        </p>
        {pathActions && !tree.missing ? (
          <GuildButton
            size="xs"
            variant="ghost"
            iconOnly
            aria-label={t("workbench.tabMenu.copyFullPath")}
            title={t("workbench.tabMenu.copyFullPath")}
            onClick={() => copyToClipboard(tree.displayPath)}
          >
            <ClipboardCopy />
          </GuildButton>
        ) : null}
      </div>
      {asking ? (
        <div role="alertdialog" aria-labelledby={titleId} className="flex min-w-0 flex-col gap-2 rounded-lg border-2 border-rose/50 bg-rose/8 px-2.5 py-2">
          <p id={titleId} className="text-[12.5px] leading-snug text-ink">{t(askKey)}</p>
          <ReleaseCliNote {...clis} />
          {dirty ? (
            <label className="flex cursor-pointer items-center gap-2 text-[12px] font-bold text-ink">
              <input
                type="checkbox"
                checked={confirmDiscard}
                disabled={busy}
                onChange={(event) => setConfirmDiscard(event.target.checked)}
                className="size-3.5 accent-rose-deep"
              />
              <span>{t("showcase.worktrees.confirmDiscard")}</span>
            </label>
          ) : null}
          <div className="flex flex-wrap justify-end gap-2">
            <GuildButton
              size="xs"
              variant="ghost"
              disabled={busy}
              onClick={() => {
                setConfirmDiscard(false);
                setAsking(false);
              }}
            >
              {t("common.cancel")}
            </GuildButton>
            <GuildButton size="xs" variant="rose" loading={busy} disabled={working || (dirty && !confirmDiscard)} onClick={() => void remove()}>
              {t(dirty ? "showcase.worktrees.discardAndRemove" : risky ? "showcase.worktrees.removeRisky" : "showcase.worktrees.remove")}
            </GuildButton>
          </div>
        </div>
      ) : (
        <GuildButton
          size="xs"
          variant="ghost"
          leadingIcon={<Trash2 />}
          disabled={held}
          className="self-start"
          onClick={() => {
            setConfirmDiscard(false);
            setAsking(true);
          }}
        >
          {t("showcase.worktrees.remove")}
        </GuildButton>
      )}
    </li>
  );
}

export function ProjectWorktreesSection({ pod }: { pod: ProjectPod }): ReactElement | null {
  const { t } = useI18n();
  const supported = useGuildStore((state) => state.capabilities.projectWorktrees);
  const editable = useGuildStore((state) => state.capabilities.projectEdit);
  const updateProject = useGuildStore((state) => state.updateProject);
  const desktop = useGuildStore((state) => state.capabilities.projectRepoPathEdit);
  const pruneProjectWorktrees = useGuildStore((state) => state.pruneProjectWorktrees);
  const releaseIdleClis = useGuildStore((state) => state.releaseIdleClis);
  const [pruning, setPruning] = useState(false);
  // The agents whose CLIs the person was asked about; nobody is added to them afterwards.
  const [asked, setAsked] = useState<readonly SeatId[]>([]);
  const query = useClientQuery(`worktrees:${pod.id}`, supported, (client) => client.listProjectWorktrees(pod.id));
  const trees = query.data ?? [];
  const clean = trees.filter(isClean);
  const { idle } = useOpenClis(heldSeats(trees));
  const asking = useOpenClis(asked).idle;
  // Only a project with its own folder can be split.
  const switchable = pod.repoPath !== null;
  if (!supported || (!switchable && trees.length === 0 && query.error === null)) return null;
  const canPrune = desktop && editable && pod.orphanedAt === null && (idle.length > 0 || clean.some(({ inUse }) => !inUse));

  const prune = async (): Promise<void> => {
    if (pruning) return;
    setPruning(true);
    try {
      if (asking.length > 0) {
        // A turn since the list was loaded may have left changes, and such a worktree stays anyway.
        const held = new Set(heldSeats(await getClient().listProjectWorktrees(pod.id)));
        const resting = asking.map(({ seatId }) => seatId).filter((seatId) => held.has(seatId) && parkedCli(findRuntime(useGuildStore.getState().snapshot, seatId))?.busy === false);
        if (!(await releaseIdleClis(resting))) return;
      }
      const result = await pruneProjectWorktrees(pod.id);
      if (!result) return;
      if (result.errors.length > 0 || result.skippedDirtyCount > 0) {
        pushToast({
          tone: "warning",
          title: t("projectSettings.worktreePolicy.pruned", { count: result.removedCount }),
          message: [
            result.skippedDirtyCount > 0 ? t("projectSettings.worktreePolicy.pruneSkipped", { count: result.skippedDirtyCount }) : null,
            ...result.errors,
          ].filter((line): line is string => line !== null).join(" ") || undefined,
        });
      }
    } catch (error) {
      reportError(error);
    } finally {
      setAsked([]);
      setPruning(false);
      query.reload();
    }
  };

  return (
    <ShowcaseSection
      title={t("showcase.worktrees.title")}
      icon={<GitBranch size={16} />}
      description={t("showcase.worktrees.description")}
      actions={
        <GuildButton size="xs" variant="ghost" iconOnly aria-label={t("common.refresh")} title={t("common.refresh")} onClick={query.reload}>
          <RefreshCw />
        </GuildButton>
      }
    >
      {switchable ? (
        <GuildToggle
          checked={pod.useWorktrees}
          disabled={!editable || pod.orphanedAt !== null}
          label={t("showcase.worktrees.use")}
          description={t(pod.useWorktrees ? "showcase.worktrees.use.on" : "showcase.worktrees.use.off")}
          onChange={(useWorktrees) => void updateProject({ projectId: pod.id, useWorktrees })}
        />
      ) : null}
      {query.error ? <p role="alert" className="text-[12.5px] text-rose-deep">{query.error}</p> : null}
      {trees.length > 0 ? (
        <ul className="flex min-w-0 flex-col gap-2">
          {trees.map((tree) => (
            <WorktreeRow key={tree.worktreeId} tree={tree} onRemoved={query.reload} />
          ))}
        </ul>
      ) : null}
      {desktop && trees.length > 0 ? (
        asking.length > 0 ? (
          <div role="alertdialog" aria-label={t("projectSettings.worktreePolicy.prune")} className="flex min-w-0 flex-col gap-2 rounded-lg border-2 border-gold/60 bg-gold/8 px-2.5 py-2">
            <ReleaseCliNote idle={asking} busy={[]} />
            <div className="flex flex-wrap justify-end gap-2">
              <GuildButton size="xs" variant="ghost" disabled={pruning} onClick={() => setAsked([])}>
                {t("common.cancel")}
              </GuildButton>
              <GuildButton size="xs" variant="wood" leadingIcon={<BrushCleaning />} loading={pruning} onClick={() => void prune()}>
                {t("projectSettings.worktreePolicy.prune")}
              </GuildButton>
            </div>
          </div>
        ) : (
          <GuildButton size="xs" variant="ghost" leadingIcon={<BrushCleaning />} loading={pruning} disabled={!canPrune} className="self-start" onClick={() => (idle.length > 0 ? setAsked(idle.map(({ seatId }) => seatId)) : void prune())}>
            {t("projectSettings.worktreePolicy.prune")}
          </GuildButton>
        )
      ) : null}
    </ShowcaseSection>
  );
}
