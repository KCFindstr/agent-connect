/**
 * Per-file review of what an agent changed: by turn (what its CLI reported) or the folder's uncommitted
 * changes now (git). Each file opens its diff on demand.
 */
import type { FileDiff, ProjectId, SeatId, SeatInstance, TurnChangeSet, WorkingTreeChanges, WorkingTreeFile } from "@acr/shared-types";
import { ChevronDown, Undo2, UserRoundSearch } from "lucide-react";
import type { ReactElement, ReactNode } from "react";
import { useCallback, useEffect, useId, useMemo, useRef, useState } from "react";

import { useI18n } from "../../i18n";
import { mentionHandle, toDaemonClientError } from "../../services";
import { findPod, useChatThread, useGuildStore, useUiStore } from "../../stores";
import { getClient } from "../../stores/guild/support";
import type { JewelTone } from "../../ui";
import { CharacterPortraitFrame, GuildBadge, GuildButton, GuildTabPanel, GuildTabs, cx, pushToast } from "../../ui";
import { buildPeerReviewRecipients, type PeerDiffReviewFile, type PeerDiffReviewInput } from "../review/peerDiffReview";
import { PeerReviewPickerModal } from "../review/PeerReviewPickerModal";
import { diffReviewKey, projectDiffReviewKey } from "../review/reviewDraftStore";
import {
  GitCommitBox,
  GitFileActionButtons,
  GitWorkingTreeHeader,
  splitWorkingTreeFiles,
  useGitActionRunner,
  type WorkingTreeScopedFile,
} from "./GitActionsBar";
import { WorkspaceCheckoutActionsMenu } from "./WorkspaceCheckoutActionsMenu";
import type { DiffReviewTarget } from "../shared/DiffBlock";
import { DiffBlock } from "../shared/DiffBlock";
import { useFormatters } from "../shared/format";
import { pathBasename } from "../shared/richMedia";

type WorkingTreeStatus = WorkingTreeFile["status"];

const KIND_TONE: Readonly<Record<WorkingTreeStatus, JewelTone>> = {
  added: "mint",
  modified: "sky",
  deleted: "rose",
  renamed: "lavender",
  untracked: "gold",
  conflicted: "rose",
};

/** The seat's turns with changes, refreshed when one of them moves. */
function useTurnChanges(seatId: SeatId): { turns: readonly TurnChangeSet[] | null; failed: boolean } {
  const session = useGuildStore((state) => `${state.sessionGen}:${state.confirmedEpoch ?? "-"}`);
  const [state, setState] = useState<{ key: string; turns: readonly TurnChangeSet[] | null; failed: boolean }>({ key: "", turns: null, failed: false });
  const key = `${session}:${seatId}`;
  useEffect(() => {
    let cancelled = false;
    let timer: ReturnType<typeof setTimeout> | null = null;
    const load = (): void => {
      void getClient()
        .listTurnChanges({ seatId, limit: 30 })
        .then((turns) => {
          if (!cancelled) setState({ key, turns, failed: false });
        })
        .catch(() => {
          if (!cancelled) setState((prev) => ({ key, turns: prev.key === key ? prev.turns : null, failed: true }));
        });
    };
    const unsubscribe = getClient().subscribe((event) => {
      if (event.kind !== "desktop_resynced" &&
        ((event.kind !== "turn_changes_updated" && event.kind !== "seat_rewound") || event.seatId !== seatId)) return;
      if (timer) clearTimeout(timer);
      timer = setTimeout(load, 300);
    });
    load();
    return () => {
      cancelled = true;
      if (timer) clearTimeout(timer);
      unsubscribe();
    };
  }, [seatId, key]);
  return state.key === key ? { turns: state.turns, failed: state.failed } : { turns: null, failed: false };
}

/** The folder's uncommitted changes, loaded when shown and on request. */
export function useWorkingTree(projectId: ProjectId, seatId: SeatId | undefined, active: boolean): { tree: WorkingTreeChanges | null; loading: boolean; revision: number; refresh: () => void } {
  const session = useGuildStore((state) => `${state.sessionGen}:${state.confirmedEpoch ?? "-"}`);
  const key = `${session}:${projectId}:${seatId ?? ""}`;
  const [state, setState] = useState<{ key: string; tree: WorkingTreeChanges | null; revision: number }>({ key: "", tree: null, revision: 0 });
  const [loading, setLoading] = useState(false);
  const [nonce, setNonce] = useState(0);
  const refresh = useCallback(() => setNonce((n) => n + 1), []);
  useEffect(() => {
    if (!active) return undefined;
    return getClient().subscribe((event) => { if (event.kind === "desktop_resynced") refresh(); });
  }, [active, refresh]);
  useEffect(() => {
    if (!active) return undefined;
    let cancelled = false;
    setLoading(true);
    void getClient()
      .getWorkingTreeChanges(seatId ? { projectId, seatId } : { projectId })
      .then((next) => {
        if (!cancelled) setState((prev) => ({ key, tree: next, revision: prev.revision + 1 }));
      })
      .catch(() => {
        if (!cancelled) setState((prev) => ({ key, tree: null, revision: prev.revision + 1 }));
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [key, projectId, seatId, active, nonce]);
  return { tree: state.key === key ? state.tree : null, loading, revision: state.key === key ? state.revision : 0, refresh };
}

function FilePath({ path, oldPath }: { path: string; oldPath: string | null }): ReactElement {
  const cut = path.lastIndexOf("/");
  return (
    <span className="flex min-w-0 flex-1 font-mono text-[12px]" title={oldPath ? `${oldPath} → ${path}` : path} dir="ltr">
      {cut > 0 ? <span className="min-w-0 truncate text-ink-muted">{path.slice(0, cut + 1)}</span> : null}
      <span className="max-w-full flex-none truncate font-bold text-ink">{path.slice(cut + 1)}</span>
    </span>
  );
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
  return (
    <li className="min-w-0">
      <div className="flex w-full min-w-0 items-center gap-1 rounded-lg px-1.5 py-1 hover:bg-gold/10 focus-within:bg-gold/10">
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

function turnTotals(turn: TurnChangeSet): { additions: number; deletions: number } {
  return turn.files.reduce((sum, file) => ({ additions: sum.additions + file.additions, deletions: sum.deletions + file.deletions }), { additions: 0, deletions: 0 });
}

export function TurnGroup({
  seat,
  turn,
  prompt,
  defaultOpen,
  showAuthor = false,
}: {
  seat: SeatInstance;
  turn: TurnChangeSet;
  prompt: string | null;
  defaultOpen: boolean;
  showAuthor?: boolean;
}): ReactElement {
  const { seatId, projectId } = seat;
  const { t } = useI18n();
  const { relative } = useFormatters();
  const bodyId = useId();
  const [open, setOpen] = useState(defaultOpen);
  const [loadingPeer, setLoadingPeer] = useState(false);
  const [peerReview, setPeerReview] = useState<PeerDiffReviewInput | null>(null);
  const hasPeers = useGuildStore((state) => buildPeerReviewRecipients(state.snapshot, seatId, projectId).length > 0);
  const reviewableFiles = useMemo(() => turn.files.filter((file) => !file.binary && !file.pruned), [turn.files]);
  const totals = turnTotals(turn);
  const calls = getClient();

  const requestRoundReview = async (): Promise<void> => {
    if (loadingPeer || reviewableFiles.length === 0) return;
    setLoadingPeer(true);
    try {
      const settled = await Promise.allSettled(
        reviewableFiles.map(async (file) => ({
          relPath: file.path,
          diff: await calls.getTurnFileDiff({ seatId, turnId: turn.turnId, path: file.path }),
        })),
      );
      const files: PeerDiffReviewFile[] = [];
      let prunedCount = 0;
      let failedCount = 0;
      let truncatedCount = 0;
      for (const result of settled) {
        if (result.status !== "fulfilled") {
          failedCount += 1;
          continue;
        }
        if (result.value.diff.pruned) {
          prunedCount += 1;
          continue;
        }
        if (result.value.diff.truncated) truncatedCount += 1;
        files.push({ relPath: result.value.relPath, unifiedDiff: result.value.diff.diff });
      }
      if (files.length === 0) {
        pushToast({ tone: "warning", title: t("changes.failed") });
        return;
      }
      if (failedCount > 0) {
        pushToast({ tone: "warning", title: t("changes.failed") });
      }
      const omittedFiles = turn.files.length - reviewableFiles.length + prunedCount;
      const authorPod = findPod(useGuildStore.getState().snapshot, projectId);
      setPeerReview({
        authorName: seat.displayName,
        authorHandle: mentionHandle(seat, authorPod),
        authorSeatId: seatId,
        turnId: turn.turnId,
        files,
        roundPrompt: prompt,
        ...(omittedFiles > 0 ? { omittedFiles } : {}),
        ...(failedCount > 0 ? { failedFiles: failedCount } : {}),
        ...(truncatedCount > 0 ? { truncatedFiles: truncatedCount } : {}),
      });
    } finally {
      setLoadingPeer(false);
    }
  };

  return (
    <section className={cx("rounded-xl border-2 bg-parchment-elevated shadow-xs", turn.rewoundAt ? "border-ink-muted/30 opacity-70" : "border-gold/60")}>
      <div className="flex items-center gap-2 px-2.5 py-1.5">
        <button type="button" aria-expanded={open} aria-controls={bodyId} onClick={() => setOpen((v) => !v)} className="flex min-w-0 flex-1 flex-col gap-0.5 text-left">
          <span className="flex w-full min-w-0 flex-wrap items-center gap-x-2 gap-y-0.5 text-[12px]">
            {showAuthor ? (
              <span className="inline-flex min-w-0 items-center gap-1.5">
                <CharacterPortraitFrame family={seat.canonicalModelFamily} name={seat.displayName} seatRole={seat.seatRole} size={18} showCrown={false} framed={false} className="flex-none" />
                <span className="max-w-[9rem] truncate font-extrabold text-ink">{seat.displayName}</span>
              </span>
            ) : null}
            <span className="font-bold text-ink">{relative(turn.endedAt ?? turn.startedAt)}</span>
            <span className="text-ink-muted">{t(turn.files.length === 1 ? "changes.files.one" : "changes.files", { count: turn.files.length })}</span>
            <span className="font-mono font-bold tabular-nums">
              <span className="text-mint-deep">+{totals.additions}</span> <span className="text-rose-deep">−{totals.deletions}</span>
            </span>
            {turn.rewoundAt ? (
              <GuildBadge size="sm" tone="neutral">
                <Undo2 size={11} strokeWidth={2.5} aria-hidden="true" />
                {t("changes.undone")}
              </GuildBadge>
            ) : turn.endedAt === null ? (
              <GuildBadge size="sm" tone="sky" className="animate-pulse">{t("changes.running")}</GuildBadge>
            ) : null}
            <ChevronDown size={14} strokeWidth={3} aria-hidden="true" className={cx("ms-auto flex-none text-gold-deep transition-transform", open && "rotate-180")} />
          </span>
          {prompt ? <span className="line-clamp-1 text-[12px] text-ink-soft">{prompt}</span> : null}
        </button>
        {hasPeers && reviewableFiles.length > 0 ? (
          <GuildButton
            size="xs"
            variant="ghost"
            leadingIcon={<UserRoundSearch size={12} />}
            disabled={loadingPeer}
            onClick={() => void requestRoundReview()}
            className="flex-none [--btn-h:22px] [--btn-px:8px] [--btn-font:11px] [--cy-cut:4px]"
          >
            {t("changes.askPeerReview")}
          </GuildButton>
        ) : null}
      </div>
      {open ? (
        <ul id={bodyId} className="flex flex-col px-1 pb-1.5">
          {turn.files.map((file) => (
            <FileRow
              key={file.path}
              path={file.path}
              oldPath={file.oldPath}
              kind={file.kind}
              additions={file.additions}
              deletions={file.deletions}
              binary={file.binary}
              pruned={file.pruned}
              load={() => calls.getTurnFileDiff({ seatId, turnId: turn.turnId, path: file.path })}
              reviewKey={diffReviewKey(seatId, turn.turnId, file.path)}
              projectId={projectId}
            />
          ))}
        </ul>
      ) : null}
      {peerReview ? (
        <PeerReviewPickerModal
          open
          onClose={() => setPeerReview(null)}
          authorSeatId={seatId}
          projectId={projectId}
          review={peerReview}
        />
      ) : null}
    </section>
  );
}

function ByTurn({ seat }: { seat: SeatInstance }): ReactElement {
  const { t } = useI18n();
  const { turns, failed } = useTurnChanges(seat.seatId);
  const focusedTurnId = useUiStore((state) => (state.focusedTurn?.seatId === seat.seatId ? state.focusedTurn.turnId : null));
  const entries = useChatThread(seat.seatId);
  // The prompt that started each turn, from the chat history.
  const prompts = useMemo(() => {
    const map = new Map<string, string>();
    for (const entry of entries) {
      const turnId = entry.turnId;
      if (turnId && entry.kind === "message" && entry.author === "human" && !map.has(turnId)) map.set(turnId, entry.text);
    }
    return map;
  }, [entries]);
  if (turns === null) return <p className="py-6 text-center text-[12.5px] text-ink-muted">{failed ? t("changes.failed") : t("common.loading")}</p>;
  const withFiles = turns.filter((turn) => turn.files.length > 0);
  if (withFiles.length === 0) return <p className="py-6 text-center text-[12.5px] text-ink-muted">{t("changes.none")}</p>;
  return (
    <div className="flex flex-col gap-2">
      {withFiles.map((turn, index) => (
        <TurnGroup
          key={`${turn.turnId}:${focusedTurnId === turn.turnId ? "f" : ""}`}
          seat={seat}
          turn={turn}
          prompt={prompts.get(turn.turnId) ?? null}
          defaultOpen={focusedTurnId ? focusedTurnId === turn.turnId : index === 0}
        />
      ))}
    </div>
  );
}

function ScopedFileList({
  scope,
  entries,
  truncated,
  projectId,
  seatId,
  revision,
  busy,
  onRunAction,
}: {
  scope: "staged" | "unstaged";
  entries: readonly WorkingTreeScopedFile[];
  truncated: boolean;
  projectId: ProjectId;
  seatId?: SeatId;
  revision: number;
  busy: boolean;
  onRunAction: ReturnType<typeof useGitActionRunner>["run"];
}): ReactElement | null {
  const { t } = useI18n();
  if (entries.length === 0) return null;
  const label = scope === "staged" ? t("git.section.staged") : t("git.section.unstaged");
  const tone: JewelTone = scope === "staged" ? "mint" : "gold";
  return (
    <div className="flex flex-col rounded-xl border-2 border-gold/60 bg-parchment-elevated shadow-xs" data-git-scope={scope}>
      <div className="flex items-center gap-1.5 border-b border-gold/30 px-2.5 py-1">
        <GuildBadge size="sm" tone={tone} className="text-[10.5px]">
          {label}
        </GuildBadge>
        <span className="text-[11px] font-bold text-ink-muted tabular-nums">
          {truncated
            ? t("git.filesTruncated", { count: entries.length })
            : t(entries.length === 1 ? "changes.files.one" : "changes.files", { count: entries.length })}
        </span>
      </div>
      <ul className="flex flex-col px-1 py-1">
        {entries.map((entry) => (
          <FileRow
            key={`${scope}:${entry.file.path}`}
            path={entry.file.path}
            oldPath={entry.oldPath}
            kind={entry.status}
            additions={entry.additions}
            deletions={entry.deletions}
            binary={entry.binary}
            refreshKey={revision}
            load={() =>
              getClient().getWorkingTreeFileDiff(
                seatId
                  ? { projectId, seatId, path: entry.file.path, scope }
                  : { projectId, path: entry.file.path, scope },
              )
            }
            reviewKey={
              seatId
                ? diffReviewKey(seatId, `uncommitted:${scope}`, entry.file.path)
                : projectDiffReviewKey(projectId, entry.file.path, scope)
            }
            projectId={projectId}
            actions={
              <GitFileActionButtons
                file={entry.file}
                scope={scope}
                status={entry.status}
                oldPath={entry.oldPath}
                hasBothScopes={entry.hasBothScopes}
                busy={busy}
                onRunAction={onRunAction}
              />
            }
          />
        ))}
      </ul>
    </div>
  );
}

export function WorkingTreeScopedSections({
  projectId,
  seatId,
  tree,
  revision,
  busy,
  onRunAction,
}: {
  projectId: ProjectId;
  seatId?: SeatId;
  tree: WorkingTreeChanges;
  revision: number;
  busy: boolean;
  onRunAction: ReturnType<typeof useGitActionRunner>["run"];
}): ReactElement | null {
  const { staged, unstaged } = useMemo(() => splitWorkingTreeFiles(tree.files), [tree.files]);
  if (staged.length === 0 && unstaged.length === 0) return null;
  return (
    <div className="flex flex-col gap-1.5">
      <ScopedFileList
        scope="staged"
        entries={staged}
        truncated={tree.truncated}
        projectId={projectId}
        seatId={seatId}
        revision={revision}
        busy={busy}
        onRunAction={onRunAction}
      />
      <ScopedFileList
        scope="unstaged"
        entries={unstaged}
        truncated={tree.truncated}
        projectId={projectId}
        seatId={seatId}
        revision={revision}
        busy={busy}
        onRunAction={onRunAction}
      />
    </div>
  );
}

function Uncommitted({ seat, active }: { seat: SeatInstance; active: boolean }): ReactElement {
  const { t } = useI18n();
  const { tree, loading, revision, refresh } = useWorkingTree(seat.projectId, seat.seatId, active);
  const target = useMemo(() => ({ projectId: seat.projectId, seatId: seat.seatId }), [seat.projectId, seat.seatId]);
  const { busy, run } = useGitActionRunner(target, refresh);
  return (
    <div className="flex flex-col gap-1.5">
      <GitWorkingTreeHeader target={target} tree={tree} loading={loading} busy={busy} onRefresh={refresh} onRunAction={run} />
      {tree === null ? (
        <p className="py-6 text-center text-[12.5px] text-ink-muted">{loading ? t("common.loading") : t("changes.failed")}</p>
      ) : !tree.git ? (
        <p className="py-6 text-center text-[12.5px] text-ink-muted">{t("changes.noGit")}</p>
      ) : tree.files.length === 0 && !tree.truncated ? (
        <p className="py-6 text-center text-[12.5px] text-ink-muted">{t("changes.clean")}</p>
      ) : (
        <>
          <WorkingTreeScopedSections
            projectId={seat.projectId}
            seatId={seat.seatId}
            tree={tree}
            revision={revision}
            busy={busy}
            onRunAction={run}
          />
          <GitCommitBox tree={tree} busy={busy} onRunAction={run} />
        </>
      )}
    </div>
  );
}

type ChangesView = "turns" | "tree";

export function ChangesSection({ seat }: { seat: SeatInstance }): ReactElement {
  const { t } = useI18n();
  const idBase = useId();
  const [view, setView] = useState<ChangesView>("turns");
  return (
    <section className="flex flex-col gap-2" aria-label={t("changes.title")}>
      <div className="flex items-center justify-between gap-2">
        <GuildTabs
          idBase={idBase}
          items={[
            { id: "turns", label: t("changes.view.turns") },
            { id: "tree", label: t("changes.view.tree") },
          ]}
          value={view}
          onChange={setView}
          dense
          aria-label={t("changes.title")}
        />
        <WorkspaceCheckoutActionsMenu projectId={seat.projectId} seatId={seat.seatId} />
      </div>
      <GuildTabPanel idBase={idBase} tabId="turns" active={view === "turns"}>
        {view === "turns" ? <ByTurn seat={seat} /> : null}
      </GuildTabPanel>
      <GuildTabPanel idBase={idBase} tabId="tree" active={view === "tree"}>
        {view === "tree" ? <Uncommitted seat={seat} active /> : null}
      </GuildTabPanel>
    </section>
  );
}
