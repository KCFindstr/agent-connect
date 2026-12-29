/**
 * Workbench diff tab: one file's patch from the working tree, an agent turn or a commit in a roomy,
 * VS Code-style viewer. Split layout when the pane is wide enough (Unified when narrow) until the
 * reader picks one; git-backed diffs also load both whole files, so unchanged regions expand and
 * "Full file" works, and can re-diff ignoring whitespace. Refresh reloads (turn diffs also follow live
 * turn updates); Open file jumps to the current file; Stage / Unstage moves a working-tree file
 * between the index and the working tree and follows it there. F7 / Shift+F7 (or Alt+F5) step through
 * changes and Ctrl+F finds while focus is anywhere in the pane.
 */
import type { DiffFileContents, FileDiff } from "@acr/shared-types";
import { Copy, FileDiff as FileDiffIcon, FileText, GitBranch, Minus, Plus, RotateCw } from "lucide-react";
import type { KeyboardEvent as ReactKeyboardEvent, ReactElement } from "react";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";

import { useI18n } from "../../i18n";
import { toDaemonClientError } from "../../services";
import { useSeat, useUiStore } from "../../stores";
import { useDevicePref } from "../../stores/devicePrefs";
import { getClient } from "../../stores/guild/support";
import type { GuildMenuItem } from "../../ui";
import { GuildBadge, GuildButton } from "../../ui";
import { splitWorkingTreeFiles, useGitActionRunner } from "../inspector/GitActionsBar";
import { writeClipboardText } from "../shared/clipboard";
import type { DiffCommands, DiffLayout, DiffSideContents } from "../shared/DiffBlock";
import { DiffBlock, diffKeyCommand } from "../shared/DiffBlock";
import { RichMenuButton } from "../shared/RichContextMenu";
import { pathBasename } from "../shared/richMedia";
import { useClientQuery } from "../shared/useClientQuery";
import type { DiffTarget } from "./diffViewerSource";
import { diffOldPath, diffSourceIsGit, diffTargetOf, diffTargetReviewKey, loadDiffContents, loadDiffTarget, resolveDiffOldPath } from "./diffViewerSource";
import { useElementWidth } from "./useElementWidth";
import { findWorkbenchTabGroup } from "./workbenchSelectors";
import { WorkbenchPaneLayout } from "./WorkbenchPaneLayout";
import type { WorkbenchDiffSource, WorkbenchTab } from "./workbenchTypes";
import { diffSourceKey } from "./workbenchTypes";

/** At or above this pane width the viewer opens side by side. */
export const DIFF_SPLIT_MIN_PX = 720;

function Note({ children, tone = "muted" }: { children: string; tone?: "muted" | "error" }): ReactElement {
  return (
    <p role="status" className={tone === "error" ? "p-4 text-center text-[13px] text-rose-deep" : "p-4 text-center text-[13px] text-ink-muted"}>
      {children}
    </p>
  );
}

function SourceBadge({ source }: { source: WorkbenchDiffSource }): ReactElement {
  const { t } = useI18n();
  switch (source.kind) {
    case "worktree":
      return (
        <GuildBadge size="sm" tone={source.scope === "staged" ? "mint" : "gold"} className="flex-none">
          {t(`diffViewer.source.${source.scope}`)}
        </GuildBadge>
      );
    case "turn":
      return <GuildBadge size="sm" tone="sky" className="flex-none">{t("diffViewer.source.turn")}</GuildBadge>;
    case "commit":
      return (
        <GuildBadge size="sm" tone="lavender" className="flex-none font-mono" title={source.sha}>
          {t("diffViewer.source.commit", { sha: source.sha.slice(0, 7) })}
        </GuildBadge>
      );
  }
}

/** Whole-file texts the viewer may expand with: none when binary, truncated or failed (labels still show). */
function usableContents(contents: DiffFileContents | null): DiffSideContents | null {
  if (!contents) return null;
  const whole = !contents.isBinary && !contents.oldTruncated && !contents.newTruncated;
  return {
    oldText: whole ? contents.oldText : null,
    newText: whole ? contents.newText : null,
    oldLabel: contents.oldLabel,
    newLabel: contents.newLabel,
  };
}

/** Stage (from Unstaged) or Unstage (from Staged), then follow the file if it still has a change in the opposite scope. */
function StageToggle({ tab, target, oldPath, disabled }: { tab: WorkbenchTab; target: DiffTarget; oldPath: string | null; disabled: boolean }): ReactElement | null {
  const { t } = useI18n();
  const repo = useMemo(() => ({ projectId: target.projectId, ...(target.seatId ? { seatId: target.seatId } : {}) }), [target.projectId, target.seatId]);
  const noop = useCallback(() => {}, []);
  const { busy, run } = useGitActionRunner(repo, noop);
  const source = target.source;
  if (source.kind !== "worktree" || source.scope === "combined") return null;
  const staging = source.scope === "unstaged";
  const label = staging ? t("git.stage") : t("git.unstage");
  const toggle = async (): Promise<void> => {
    const unstagePaths = oldPath && oldPath !== target.relPath ? [target.relPath, oldPath] : [target.relPath];
    const ok = await run(staging ? { kind: "stage_files", paths: [target.relPath] } : { kind: "unstage_files", paths: unstagePaths });
    if (!ok) return;
    const nextScope = staging ? "staged" : "unstaged";
    let nextTarget: { relPath: string; oldPath: string | null } | null = null;
    let needsProbe = false;
    try {
      const tree = await getClient().getWorkingTreeChanges(repo);
      const candidates = splitWorkingTreeFiles(tree.files)[nextScope];
      const matched =
        candidates.find((entry) => entry.file.path === target.relPath) ??
        candidates.find(
          (entry) =>
            entry.oldPath === target.relPath ||
            (oldPath !== null && (entry.file.path === oldPath || entry.oldPath === oldPath)),
        ) ??
        null;
      if (matched) {
        nextTarget = { relPath: matched.file.path, oldPath: matched.oldPath };
      } else if (tree.truncated) {
        needsProbe = true;
      }
    } catch {
      needsProbe = true;
    }
    if (needsProbe) {
      try {
        const probe = await getClient().getWorkingTreeFileDiff({
          ...repo,
          path: target.relPath,
          scope: nextScope,
        });
        if (!probe.pruned && (probe.diff.trim() !== "" || probe.truncated)) {
          nextTarget = { relPath: target.relPath, oldPath: diffOldPath(probe.diff, target.relPath) };
        }
      } catch (caught: unknown) {
        if (toDaemonClientError(caught).code !== "NOT_FOUND") {
          nextTarget = { relPath: target.relPath, oldPath };
        }
      }
    }
    const ui = useUiStore.getState();
    const group = findWorkbenchTabGroup(ui.workbench, tab.id);
    if (nextTarget) {
      ui.openWorkbenchTab(
        {
          kind: "diff",
          title: pathBasename(nextTarget.relPath),
          projectId: target.projectId,
          relPath: nextTarget.relPath,
          ...(nextTarget.oldPath ? { oldPath: nextTarget.oldPath } : {}),
          diffSource: { kind: "worktree", scope: nextScope },
          ...(target.seatId ? { seatId: target.seatId } : {}),
        },
        { preview: false, ...(group ? { groupId: group.id } : {}) },
      );
    }
    if (group) useUiStore.getState().closeWorkbenchTab(group.id, tab.id);
  };
  return (
    <GuildButton size="xs" variant="ghost" iconOnly aria-label={label} title={label} disabled={busy || disabled} onClick={() => void toggle()}>
      {staging ? <Plus /> : <Minus />}
    </GuildButton>
  );
}

export function DiffViewerPane({ tab }: { tab: WorkbenchTab }): ReactElement {
  const { t } = useI18n();
  const target = useMemo(() => diffTargetOf(tab), [tab]);
  const seat = useSeat(tab.seatId ?? null);
  const git = target !== null && diffSourceIsGit(target.source);
  const [whitespaceChoice, setIgnoreWhitespace] = useState<boolean | null>(null);
  const ignoreWhitespaceByDefault = useDevicePref("diff.ignoreWhitespace");
  const ignoreWhitespace = whitespaceChoice ?? ignoreWhitespaceByDefault;
  const contextLines = useDevicePref("diff.contextLines");
  const [refreshNonce, setRefreshNonce] = useState(0);
  const ws = git && ignoreWhitespace;
  const baseKey = target ? `diff\u0001${target.projectId}\u0001${target.seatId ?? ""}\u0001${diffSourceKey(target.source)}\u0001${target.relPath}` : "";
  const syncKey = `${baseKey}${ws ? "\u0001w" : ""}${git ? `\u0001${contextLines}` : ""}\u0001${refreshNonce}`;
  // Only commit objects are immutable. Turn changes may have arrived while hidden.
  const retainOnHide = target?.source.kind === "commit";
  const query = useClientQuery(syncKey, target !== null, (client) =>
    target ? loadDiffTarget(client, target, { ignoreWhitespace: ws, contextLines }) : Promise.reject(new Error("missing diff target")),
    { retainOnHide },
  );
  const { reload } = query;

  // Toggling whitespace keeps showing the previous patch until the new one lands, instead of flashing "Loading".
  const lastRef = useRef<{ key: string; diff: FileDiff } | null>(null);
  useEffect(() => {
    if (query.data) lastRef.current = { key: baseKey, diff: query.data };
  }, [query.data, baseKey]);
  const diff = query.data ?? (lastRef.current?.key === baseKey ? lastRef.current.diff : null);

  const hasPatch = diff !== null && !diff.pruned && diff.diff.trim() !== "";
  const oldPath = useMemo(() => resolveDiffOldPath(target, diff), [target, diff]);
  const canLoadContents = git && query.data !== null && hasPatch && !diff.truncated && query.error === null;
  const contentsQuery = useClientQuery(
    `diff-contents\u0001${syncKey}\u0001${oldPath ?? ""}`,
    canLoadContents,
    (client) => (target ? loadDiffContents(client, target, oldPath) : null) ?? Promise.reject(new Error("no contents for this diff")),
    { retainOnHide },
  );
  const contents = useMemo(
    () => (canLoadContents && contentsQuery.error === null ? usableContents(contentsQuery.data) : null),
    [canLoadContents, contentsQuery.data, contentsQuery.error],
  );
  const refresh = useCallback(() => {
    setRefreshNonce((n) => n + 1);
  }, []);

  // A running turn keeps rewriting its diff: follow it while this tab is open.
  const turnSeat = target?.source.kind === "turn" ? target.seatId : undefined;
  const turnId = target?.source.kind === "turn" ? target.source.turnId : undefined;
  useEffect(() => {
    if (!turnSeat || !turnId) return undefined;
    let timer: ReturnType<typeof setTimeout> | null = null;
    const unsubscribe = getClient().subscribe((event) => {
      if (event.kind !== "turn_changes_updated" || event.seatId !== turnSeat || event.turnId !== turnId) return;
      if (timer) clearTimeout(timer);
      timer = setTimeout(reload, 300);
    });
    return () => {
      if (timer) clearTimeout(timer);
      unsubscribe();
    };
  }, [turnSeat, turnId, reload]);

  const rootRef = useRef<HTMLDivElement | null>(null);
  const width = useElementWidth(rootRef);
  const [layoutChoice, setLayoutChoice] = useState<DiffLayout | null>(null);
  const preferredLayout = useDevicePref("diff.layout");
  const layout: DiffLayout = layoutChoice ?? (preferredLayout !== "auto" ? preferredLayout : width >= DIFF_SPLIT_MIN_PX ? "split" : "unified");
  const commandsRef = useRef<DiffCommands | null>(null);

  const openFile = (): void => {
    if (!target) return;
    useUiStore.getState().openWorkbenchTab(
      { kind: "file", title: pathBasename(target.relPath), projectId: target.projectId, relPath: target.relPath, ...(target.seatId ? { seatId: target.seatId } : {}) },
      { preview: false },
    );
  };

  const copyExtras: GuildMenuItem[] = [];
  if (contents?.newText != null) {
    const text = contents.newText;
    copyExtras.push({ id: "copyModified", label: t("diffViewer.copyModified"), icon: <Copy size={13} className="text-oak" />, onSelect: () => void writeClipboardText(text) });
  }
  if (contents?.oldText != null) {
    const text = contents.oldText;
    copyExtras.push({ id: "copyOriginal", label: t("diffViewer.copyOriginal"), icon: <Copy size={13} className="text-oak" />, onSelect: () => void writeClipboardText(text) });
  }

  const header = (
    <>
      <FileDiffIcon size={15} aria-hidden="true" className="flex-none text-oak" />
      <span title={tab.relPath ?? tab.title} dir="ltr" className="min-w-[5rem] flex-1 truncate font-mono text-[12.5px] font-bold text-ink">
        {tab.relPath ?? tab.title}
      </span>
      {target ? <SourceBadge source={target.source} /> : null}
      {seat ? (
        <GuildBadge size="sm" tone="lavender" variant="outline" icon={<GitBranch size={11} strokeWidth={2.4} />} className="max-w-[30%] min-w-0 shrink">
          <span className="min-w-0 truncate">{seat.displayName}</span>
        </GuildBadge>
      ) : null}
      {target ? (
        <>
          <StageToggle tab={tab} target={target} oldPath={oldPath} disabled={diff === null} />
          <GuildButton size="xs" variant="ghost" iconOnly aria-label={t("common.refresh")} title={t("common.refresh")} disabled={query.loading} onClick={refresh}>
            <RotateCw className={query.loading ? "animate-spin" : undefined} />
          </GuildButton>
          <GuildButton size="xs" variant="ghost" iconOnly aria-label={t("diffViewer.openFile")} title={t("diffViewer.openFile")} onClick={openFile}>
            <FileText />
          </GuildButton>
          <RichMenuButton
            target={{ kind: "file", path: target.relPath, projectId: target.projectId, ...(target.seatId ? { seatId: target.seatId } : {}) }}
            omit={["openPreview"]}
            extra={copyExtras}
          />
        </>
      ) : null}
    </>
  );

  let body: ReactElement;
  if (!target) body = <Note>{t("workbench.pane.unavailable")}</Note>;
  else if (diff?.pruned) body = <Note>{t("changes.pruned")}</Note>;
  else if (diff && !hasPatch) {
    body = ws ? (
      <div className="flex flex-col items-center gap-2 p-4">
        <Note>{t("diffViewer.whitespaceOnly")}</Note>
        <GuildButton size="xs" variant="ghost" onClick={() => setIgnoreWhitespace(false)}>
          {t("diffViewer.showWhitespace")}
        </GuildButton>
      </div>
    ) : (
      <Note>{t(diff.truncated ? "changes.truncated" : "diffViewer.empty")}</Note>
    );
  } else if (diff) {
    body = (
      <>
        {query.error !== null ? (
          <div role="alert" className="flex flex-none items-center gap-2 border-b border-rose/40 bg-rose/10 px-3 py-1 text-[11.5px] font-bold text-rose-deep">
            <span className="min-w-0 flex-1">{t("diffViewer.error")}</span>
            <GuildButton size="xs" variant="ghost" leadingIcon={<RotateCw />} onClick={refresh}>
              {t("common.retry")}
            </GuildButton>
          </div>
        ) : null}
        {diff.truncated ? (
          <p role="note" className="flex-none border-b border-amber/40 bg-amber/10 px-3 py-1 text-[11.5px] font-bold text-ink-soft">
            {t("changes.truncated")}
          </p>
        ) : null}
        <div className="flex min-h-0 flex-1 flex-col">
          <DiffBlock
            unifiedDiff={diff.diff}
            path={target.relPath}
            fill
            fullViewer
            contents={contents}
            layout={layout}
            onLayoutChange={setLayoutChoice}
            {...(git ? { ignoreWhitespace, onIgnoreWhitespaceChange: setIgnoreWhitespace } : {})}
            commandsRef={commandsRef}
            reviewTarget={{ reviewKey: diffTargetReviewKey(target), title: pathBasename(target.relPath), relPath: target.relPath, projectId: target.projectId }}
          />
        </div>
      </>
    );
  } else if (query.error !== null) {
    body = (
      <div className="flex flex-col items-center gap-2 p-4">
        <Note tone="error">{t("diffViewer.error")}</Note>
        <GuildButton size="xs" variant="ghost" leadingIcon={<RotateCw />} onClick={refresh}>
          {t("common.retry")}
        </GuildButton>
      </div>
    );
  } else body = <Note>{t("diffViewer.loading")}</Note>;

  // Shortcuts work from anywhere in the pane (header buttons included); the diff body handles its own first.
  const onKeyDown = (event: ReactKeyboardEvent<HTMLDivElement>): void => {
    if (event.defaultPrevented) return;
    const command = diffKeyCommand(event);
    const commands = commandsRef.current;
    if (command === null || commands === null) return;
    event.preventDefault();
    if (command === "find") commands.openFind();
    else commands.navigate(command === "next" ? 1 : -1);
  };

  return (
    <div ref={rootRef} className="flex min-h-0 min-w-0 flex-1 flex-col" onKeyDown={onKeyDown}>
      <WorkbenchPaneLayout header={header} scroll={false} padded={false}>
        {body}
      </WorkbenchPaneLayout>
    </div>
  );
}
