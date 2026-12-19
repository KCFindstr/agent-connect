/**
 * Workbench diff tab: one file's patch from the working tree, an agent turn or a commit in a roomy,
 * VS Code-style viewer. Split layout when the pane is wide enough (Unified when narrow) until the
 * reader picks one; Refresh reloads (turn diffs also follow live turn updates); Open file jumps to the
 * current file; gutter and selection comments share their queue with the inline Changes rows.
 */
import { FileDiff, FileText, GitBranch, RotateCw } from "lucide-react";
import type { ReactElement } from "react";
import { useEffect, useMemo, useRef, useState } from "react";

import { useI18n } from "../../i18n";
import { useSeat, useUiStore } from "../../stores";
import { getClient } from "../../stores/guild/support";
import { GuildBadge, GuildButton } from "../../ui";
import type { DiffLayout } from "../shared/DiffBlock";
import { DiffBlock } from "../shared/DiffBlock";
import { pathBasename } from "../shared/richMedia";
import { useClientQuery } from "../shared/useClientQuery";
import { diffTargetOf, diffTargetReviewKey, loadDiffTarget } from "./diffViewerSource";
import { useElementWidth } from "./useElementWidth";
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

export function DiffViewerPane({ tab }: { tab: WorkbenchTab }): ReactElement {
  const { t } = useI18n();
  const target = useMemo(() => diffTargetOf(tab), [tab]);
  const seat = useSeat(tab.seatId ?? null);
  const key = target ? `diff\u0001${target.projectId}\u0001${target.seatId ?? ""}\u0001${diffSourceKey(target.source)}\u0001${target.relPath}` : "";
  const query = useClientQuery(key, target !== null, (client) =>
    target ? loadDiffTarget(client, target) : Promise.reject(new Error("missing diff target")),
  );
  const { reload } = query;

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
  const layout: DiffLayout = layoutChoice ?? (width >= DIFF_SPLIT_MIN_PX ? "split" : "unified");

  const openFile = (): void => {
    if (!target) return;
    useUiStore.getState().openWorkbenchTab(
      { kind: "file", title: pathBasename(target.relPath), projectId: target.projectId, relPath: target.relPath, ...(target.seatId ? { seatId: target.seatId } : {}) },
      { preview: false },
    );
  };

  const header = (
    <>
      <FileDiff size={15} aria-hidden="true" className="flex-none text-oak" />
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
          <GuildButton size="xs" variant="ghost" iconOnly aria-label={t("common.refresh")} title={t("common.refresh")} disabled={query.loading} onClick={reload}>
            <RotateCw className={query.loading ? "animate-spin" : undefined} />
          </GuildButton>
          <GuildButton size="xs" variant="ghost" iconOnly aria-label={t("diffViewer.openFile")} title={t("diffViewer.openFile")} onClick={openFile}>
            <FileText />
          </GuildButton>
        </>
      ) : null}
    </>
  );

  const diff = query.data;
  let body: ReactElement;
  if (!target) body = <Note>{t("workbench.pane.unavailable")}</Note>;
  else if (diff?.pruned) body = <Note>{t("changes.pruned")}</Note>;
  else if (diff) {
    body =
      diff.diff.trim() === "" ? (
        <Note>{t(diff.truncated ? "changes.truncated" : "diffViewer.empty")}</Note>
      ) : (
        <>
          {query.error !== null ? (
            <div role="alert" className="flex flex-none items-center gap-2 border-b border-rose/40 bg-rose/10 px-3 py-1 text-[11.5px] font-bold text-rose-deep">
              <span className="min-w-0 flex-1">{t("diffViewer.error")}</span>
              <GuildButton size="xs" variant="ghost" leadingIcon={<RotateCw />} onClick={reload}>
                {t("common.retry")}
              </GuildButton>
            </div>
          ) : null}
          {diff.truncated ? (
            <p role="note" className="flex-none border-b border-amber/40 bg-amber/10 px-3 py-1 text-[11.5px] font-bold text-ink-soft">
              {t("changes.truncated")}
            </p>
          ) : null}
          <div className="flex min-h-0 flex-1 flex-col p-2">
            <DiffBlock
              unifiedDiff={diff.diff}
              path={target.relPath}
              fill
              layout={layout}
              onLayoutChange={setLayoutChoice}
              reviewTarget={{ reviewKey: diffTargetReviewKey(target), title: pathBasename(target.relPath), relPath: target.relPath, projectId: target.projectId }}
            />
          </div>
        </>
      );
  } else if (query.error !== null) {
    body = (
      <div className="flex flex-col items-center gap-2 p-4">
        <Note tone="error">{t("diffViewer.error")}</Note>
        <GuildButton size="xs" variant="ghost" leadingIcon={<RotateCw />} onClick={reload}>
          {t("common.retry")}
        </GuildButton>
      </div>
    );
  } else body = <Note>{t("diffViewer.loading")}</Note>;

  return (
    <div ref={rootRef} className="flex min-h-0 min-w-0 flex-1 flex-col">
      <WorkbenchPaneLayout header={header} scroll={false} padded={false}>
        {body}
      </WorkbenchPaneLayout>
    </div>
  );
}
