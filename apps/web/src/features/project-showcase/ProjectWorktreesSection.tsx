/** Separate copies of the repository this app made so two agents can write at the same time, how to remove one, and the
 * "No worktrees" switch that makes agents share the folder and take turns instead. */
import type { ProjectPod, ProjectWorktree } from "@acr/shared-types";
import { BrushCleaning, ClipboardCopy, GitBranch, RefreshCw, Trash2 } from "lucide-react";
import type { ReactElement } from "react";
import { useState } from "react";

import { useI18n } from "../../i18n";
import { useGuildStore } from "../../stores";
import { getClient, reportError } from "../../stores/guild/support";
import { GuildBadge, GuildButton, GuildToggle, pushToast } from "../../ui";
import { copyToClipboard } from "../shared/clipboard";
import { useFormatters } from "../shared/format";
import { useClientQuery } from "../shared/useClientQuery";
import { ShowcaseSection } from "./ShowcaseSection";

/** True when removing would lose something, or when that could not be checked. */
function holdsWork(tree: ProjectWorktree): boolean {
  return tree.dirty !== false || tree.unmergedCommits !== 0;
}

function WorktreeRow({ tree, onRemoved }: { tree: ProjectWorktree; onRemoved: () => void }): ReactElement {
  const { t } = useI18n();
  const pathActions = useGuildStore((state) => state.capabilities.workspacePathActions);
  const { relative } = useFormatters();
  const [asking, setAsking] = useState(false);
  const [busy, setBusy] = useState(false);
  const risky = !tree.missing && holdsWork(tree);

  const remove = async (): Promise<void> => {
    setBusy(true);
    try {
      const outcome = await getClient().removeWorktree({
        worktreeId: tree.worktreeId,
        expectedHead: tree.headOid,
        discard: risky,
        expectedDirty: tree.dirty,
        expectedContentsToken: tree.contentsToken,
        expectedUnmergedCommits: tree.unmergedCommits,
      });
      pushToast({ tone: "success", title: t(outcome.branchKept ? "showcase.worktrees.removedKeptBranch" : "showcase.worktrees.removed", { branch: outcome.branch }) });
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
        {tree.inUse ? <GuildBadge size="sm" tone="sky">{t("showcase.worktrees.inUse")}</GuildBadge> : null}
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
        <div role="alert" className="flex min-w-0 flex-wrap items-center gap-2 rounded-lg border-2 border-rose/50 bg-rose/8 px-2 py-1.5">
          <p className="min-w-0 flex-1 basis-48 text-[12.5px] leading-snug text-ink">{t(risky ? "showcase.worktrees.askRisky" : "showcase.worktrees.ask")}</p>
          <GuildButton size="xs" variant="ghost" disabled={busy} onClick={() => setAsking(false)}>{t("common.cancel")}</GuildButton>
          <GuildButton size="xs" variant="rose" loading={busy} onClick={() => void remove()}>{t(risky ? "showcase.worktrees.removeRisky" : "showcase.worktrees.remove")}</GuildButton>
        </div>
      ) : (
        <GuildButton size="xs" variant="ghost" leadingIcon={<Trash2 />} disabled={tree.inUse} className="self-start" onClick={() => setAsking(true)}>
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
  const [pruning, setPruning] = useState(false);
  const query = useClientQuery(`worktrees:${pod.id}`, supported, (client) => client.listProjectWorktrees(pod.id));
  const trees = query.data ?? [];
  // Only a project with its own folder can be split; an older daemon does not report the switch.
  const switchable = pod.noWorktrees !== undefined && pod.repoPath !== null;
  if (!supported || (!switchable && trees.length === 0 && query.error === null)) return null;
  const off = pod.noWorktrees === true;
  const canPrune = desktop && editable && pod.orphanedAt === null && trees.some((tree) => !tree.inUse);

  const prune = async (): Promise<void> => {
    if (pruning) return;
    setPruning(true);
    try {
      const result = await pruneProjectWorktrees(pod.id);
      if (!result) return;
      pushToast({
        tone: result.errors.length > 0 ? "warning" : "success",
        title: t("projectSettings.worktreePolicy.pruned", { count: result.removedCount }),
        message: [
          result.skippedDirtyCount > 0 ? t("projectSettings.worktreePolicy.pruneSkipped", { count: result.skippedDirtyCount }) : null,
          ...result.errors,
        ].filter((line): line is string => line !== null).join(" ") || undefined,
      });
    } finally {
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
          checked={off}
          disabled={!editable || pod.orphanedAt !== null}
          label={t("showcase.worktrees.off")}
          description={t(off ? "showcase.worktrees.off.on" : "showcase.worktrees.off.off")}
          onChange={(noWorktrees) => void updateProject({ projectId: pod.id, noWorktrees })}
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
        <GuildButton size="xs" variant="ghost" leadingIcon={<BrushCleaning />} loading={pruning} disabled={!canPrune} className="self-start" onClick={() => void prune()}>
          {t("projectSettings.worktreePolicy.prune")}
        </GuildButton>
      ) : null}
    </ShowcaseSection>
  );
}
