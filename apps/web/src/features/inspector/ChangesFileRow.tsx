/**
 * One changed file with its kind, path and line counts; its unified diff loads the first time the row
 * opens. Shared by the turn, uncommitted and commit lists of the Changes view. Right-clicking the row
 * shows the shared file menu for its workspace path, plus "Open in Diff Viewer".
 */
import type { FileDiff, ProjectId, SeatId, WorkingTreeFile } from "@acr/shared-types";
import { ChevronDown, FileDiff as FileDiffIcon } from "lucide-react";
import type { MouseEvent as ReactMouseEvent, ReactElement, ReactNode } from "react";
import { useEffect, useId, useRef, useState } from "react";

import type { TranslateFn } from "../../i18n";
import { useI18n } from "../../i18n";
import { toDaemonClientError } from "../../services";
import type { GuildMenuItem, JewelTone } from "../../ui";
import { GuildBadge, GuildButton, cx } from "../../ui";
import type { DiffReviewTarget } from "../shared/DiffBlock";
import { DiffBlock } from "../shared/DiffBlock";
import { openRichContextMenu } from "../shared/RichContextMenu";
import type { RichMenuTarget } from "../shared/richMenu";
import { pathBasename } from "../shared/richMedia";
import type { DiffTarget } from "../workbench/diffViewerSource";
import { openDiffViewer } from "../workbench/diffViewerSource";

type WorkingTreeStatus = WorkingTreeFile["status"];

const KIND_TONE: Readonly<Record<WorkingTreeStatus, JewelTone>> = {
  added: "mint",
  modified: "sky",
  deleted: "rose",
  renamed: "lavender",
  untracked: "gold",
  conflicted: "rose",
};

function FilePath({ path, oldPath }: { path: string; oldPath: string | null }): ReactElement {
  const cut = path.lastIndexOf("/");
  return (
    <span className="flex min-w-0 flex-1 font-mono text-[12px]" title={oldPath ? `${oldPath} → ${path}` : path} dir="ltr">
      {cut > 0 ? <span className="min-w-0 truncate text-ink-muted">{path.slice(0, cut + 1)}</span> : null}
      <span className="max-w-full flex-none truncate font-bold text-ink">{path.slice(cut + 1)}</span>
    </span>
  );
}

/** The right-click menu for a changed file: its workspace path's shared actions, plus the full diff viewer when it has one. */
export function changedFileMenu(
  t: TranslateFn,
  { path, projectId, seatId, viewerTarget }: { path: string; projectId: ProjectId; seatId?: SeatId; viewerTarget?: DiffTarget | null },
): { target: RichMenuTarget; extra: GuildMenuItem[] } {
  const effectiveSeatId = seatId ?? viewerTarget?.seatId;
  const target: RichMenuTarget = {
    kind: "file",
    path,
    projectId,
    ...(effectiveSeatId ? { seatId: effectiveSeatId } : {}),
    directory: false,
  };
  const extra: GuildMenuItem[] = viewerTarget
    ? [
        {
          id: "openInDiffViewer",
          label: t("changes.openInViewer"),
          icon: <FileDiffIcon size={13} className="text-oak" />,
          onSelect: () => openDiffViewer(viewerTarget),
        },
      ]
    : [];
  return { target, extra };
}

/** What an open file row shows: its diff, or why there is none. */
export function FileDiffBody({
  binary,
  pruned,
  error,
  diff,
  reviewTarget,
}: {
  binary: boolean;
  pruned: boolean;
  error: string | null;
  diff: FileDiff | null;
  reviewTarget?: DiffReviewTarget;
}): ReactElement | null {
  const { t } = useI18n();
  if (binary) return null;
  if (pruned || diff?.pruned) return <p className="text-[11.5px] text-ink-muted">{t("changes.pruned")}</p>;
  if (error) return <p className="text-[12px] text-rose-deep">{error}</p>;
  if (diff === null) return <p className="text-[12px] text-ink-muted">{t("common.loading")}</p>;
  return (
    <>
      <DiffBlock unifiedDiff={diff.diff} reviewTarget={reviewTarget} />
      {diff.truncated ? <p className="mt-1 text-[11.5px] text-ink-muted">{t("changes.truncated")}</p> : null}
    </>
  );
}

/** One file: kind, path and counts; its diff loads the first time it opens, unless it is no longer kept. */
export function FileRow({
  path,
  oldPath,
  kind,
  additions,
  deletions,
  binary,
  pruned = false,
  load,
  refreshKey,
  reviewKey,
  projectId,
  actions,
  viewerTarget,
}: {
  path: string;
  oldPath: string | null;
  kind: WorkingTreeStatus;
  additions: number;
  deletions: number;
  binary: boolean;
  pruned?: boolean;
  load: () => Promise<FileDiff>;
  /** Incremented when the parent working tree refreshes, invalidating cached patches. */
  refreshKey?: number;
  reviewKey: string;
  projectId: ProjectId;
  actions?: ReactNode;
  /** Where the full-pane diff viewer loads this file from; omit to hide its button. */
  viewerTarget?: DiffTarget;
}): ReactElement {
  const { t } = useI18n();
  const bodyId = useId();
  const [open, setOpen] = useState(false);
  const [diffState, setDiffState] = useState<{ rev: number | undefined; diff: FileDiff | null; error: string | null }>({
    rev: refreshKey,
    diff: null,
    error: null,
  });
  const diff = diffState.rev === refreshKey ? diffState.diff : null;
  const error = diffState.rev === refreshKey ? diffState.error : null;
  const loadRef = useRef(load);
  loadRef.current = load;

  useEffect(() => {
    if (!open || binary || pruned) return undefined;
    if (diffState.rev === refreshKey && (diffState.diff !== null || diffState.error !== null)) return undefined;
    let cancelled = false;
    loadRef.current()
      .then((next) => {
        if (!cancelled) setDiffState({ rev: refreshKey, diff: next, error: null });
      })
      .catch((caught: unknown) => {
        if (!cancelled) setDiffState({ rev: refreshKey, diff: null, error: toDaemonClientError(caught).message });
      });
    return () => {
      cancelled = true;
    };
  }, [open, binary, pruned, refreshKey, diffState.rev, diffState.diff, diffState.error]);

  const toggle = (): void => {
    const next = !open;
    if (next && diff === null && error !== null) {
      setDiffState({ rev: refreshKey, diff: null, error: null });
    }
    setOpen(next);
  };
  const canView = viewerTarget !== undefined && !binary && !pruned;
  const onContextMenu = (event: ReactMouseEvent<HTMLDivElement>): void => {
    const menu = changedFileMenu(t, {
      path,
      projectId,
      ...(viewerTarget?.seatId ? { seatId: viewerTarget.seatId } : {}),
      viewerTarget: canView ? viewerTarget : null,
    });
    openRichContextMenu(event, menu.target, { extra: menu.extra });
  };
  return (
    <li className="min-w-0">
      <div
        className="group flex w-full min-w-0 items-center gap-1 rounded-lg px-1.5 py-1 hover:bg-gold/10 focus-within:bg-gold/10"
        data-touch-menu=""
        onContextMenu={onContextMenu}
      >
        <button
          type="button"
          aria-expanded={open}
          aria-controls={bodyId}
          onClick={toggle}
          className="flex min-w-0 flex-1 items-center gap-2 text-left outline-none"
        >
          <GuildBadge size="sm" tone={KIND_TONE[kind]} title={t(`changes.kind.${kind}`)} className="w-5 flex-none justify-center px-0">
            {t(`changes.kindShort.${kind}`)}
          </GuildBadge>
          <FilePath path={path} oldPath={oldPath} />
          {binary ? (
            <span className="flex-none text-[11.5px] text-ink-muted">{t("changes.binary")}</span>
          ) : (
            <span className="flex-none font-mono text-[11.5px] font-bold tabular-nums">
              <span className="text-mint-deep">+{additions}</span> <span className="text-rose-deep">−{deletions}</span>
            </span>
          )}
          <ChevronDown size={13} strokeWidth={3} aria-hidden="true" className={cx("flex-none text-gold-deep transition-transform", open && "rotate-180")} />
        </button>
        {canView && viewerTarget ? (
          <GuildButton
            size="xs"
            variant="ghost"
            iconOnly
            aria-label={t("changes.openInViewer")}
            title={t("changes.openInViewer")}
            onClick={() => openDiffViewer(viewerTarget)}
            className="flex-none opacity-0 transition-opacity group-hover:opacity-100 group-focus-within:opacity-100 focus-visible:opacity-100 [@media(hover:none)]:opacity-70"
          >
            <FileDiffIcon />
          </GuildButton>
        ) : null}
        {actions}
      </div>
      {open ? (
        <div id={bodyId} className="pb-1.5 ps-1.5">
          <FileDiffBody binary={binary} pruned={pruned} error={error} diff={diff} reviewTarget={{ reviewKey, title: pathBasename(path), relPath: path, projectId }} />
        </div>
      ) : null}
    </li>
  );
}
