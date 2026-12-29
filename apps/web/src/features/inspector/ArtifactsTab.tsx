/** What this agent changed (per file, by turn or uncommitted) + the pod's pinned artifacts via the shared card. */
import type { SeatInstance } from "@acr/shared-types";
import { FileCode2 } from "lucide-react";
import type { MouseEvent, ReactElement } from "react";
import { useMemo } from "react";

import { useI18n } from "../../i18n";
import type { ChatDiffEntry } from "../../services";
import { useGuildStore } from "../../stores";
import { diffReviewKey } from "../review/reviewDraftStore";
import { ArtifactList } from "../shared/ArtifactCard";
import { isArtifactPinned } from "../shared/artifactPin";
import { openRichContextMenu } from "../shared/RichContextMenu";
import { DiffBlock, DiffStatCounts, diffStats } from "../shared/DiffBlock";
import { pathBasename } from "../shared/richMedia";
import { ChangesSection } from "./ChangesSection";

export interface ArtifactsTabProps {
  seat: SeatInstance;
}

export function ArtifactsTab({ seat }: ArtifactsTabProps): ReactElement {
  const { t } = useI18n();
  const chatByThread = useGuildStore((state) => state.chatByThread);
  const board = useGuildStore((state) => state.whiteboardsByProject[seat.projectId]);
  const reviewing = useGuildStore((state) => state.capabilities.diffReview);
  const diffs = useMemo(() => {
    const ownThreads = Object.entries(chatByThread).filter(
      ([key]) => key === seat.seatId || key.startsWith(`child:${seat.seatId}:`),
    );
    return ownThreads
      .flatMap(([, entries]) => entries)
      .filter((entry): entry is ChatDiffEntry => entry.kind === "diff")
      .sort((a, b) => b.createdAt.localeCompare(a.createdAt));
  }, [chatByThread, seat.seatId]);
  const artifacts = (board?.artifacts ?? []).filter(isArtifactPinned);

  if (!reviewing && diffs.length === 0 && artifacts.length === 0) {
    return <p className="py-10 text-center text-[13px] text-ink-muted">{t("artifacts.empty")}</p>;
  }

  return (
    <div className="flex flex-col gap-4">
      {reviewing ? <ChangesSection seat={seat} /> : null}
      {artifacts.length > 0 ? (
        <section className="flex flex-col gap-2">
          <h3 className="pcr-display text-[13px] text-ink-soft">{t("artifacts.pinned")}</h3>
          <ArtifactList artifacts={artifacts} ariaLabel={t("artifacts.pinned")} />
        </section>
      ) : null}
      {!reviewing && diffs.length > 0 ? (
        <section className="flex flex-col gap-2">
          <h3 className="pcr-display text-[13px] text-ink-soft">{t("artifacts.diffs")}</h3>
          {diffs.map((diff) => {
            const stats = diffStats(diff.unifiedDiff);
            const title = diff.filePath || t("chat.diff.changes");
            const filePath = diff.filePath;
            const onContextMenu =
              filePath !== ""
                ? (event: MouseEvent<HTMLElement>) =>
                    openRichContextMenu(event, { kind: "file", path: filePath, projectId: seat.projectId, seatId: seat.seatId })
                : undefined;
            const fileCountLabel =
              stats.files !== null && (diff.filePath === "" || stats.files > 1)
                ? t(stats.files === 1 ? "changes.files.one" : "changes.files", { count: stats.files })
                : null;
            if (stats.isSummaryOnly) {
              return (
                <div key={diff.id} data-touch-menu={onContextMenu ? "" : undefined} onContextMenu={onContextMenu} className="flex flex-wrap items-center gap-2 rounded-2xl border-2 border-gold/60 bg-parchment-elevated px-3 py-2 text-[12.5px]">
                  <FileCode2 size={14} aria-hidden="true" className="flex-none text-oak" />
                  <span className="min-w-0 truncate font-mono font-bold text-ink">{title}</span>
                  {fileCountLabel ? (
                    <span className="flex-none text-[12px] font-semibold text-ink-muted">· {fileCountLabel}</span>
                  ) : null}
                  <DiffStatCounts added={stats.added} removed={stats.removed} className="ms-auto flex-none text-[12.5px]" />
                </div>
              );
            }
            return (
              <details key={diff.id} className="rounded-2xl border-2 border-gold/60 bg-parchment-elevated p-2">
                <summary data-touch-menu={onContextMenu ? "" : undefined} onContextMenu={onContextMenu} className="flex cursor-pointer items-center gap-2 px-1 text-[12.5px]">
                  <FileCode2 size={14} aria-hidden="true" className="flex-none text-oak" />
                  <span className="min-w-0 flex-1 truncate font-mono font-bold text-ink">
                    {title}
                    {fileCountLabel ? <span className="font-sans text-[12px] font-semibold text-ink-muted"> · {fileCountLabel}</span> : null}
                  </span>
                  <DiffStatCounts added={stats.added} removed={stats.removed} className="flex-none text-[12.5px]" />
                </summary>
                <DiffBlock
                  unifiedDiff={diff.unifiedDiff}
                  className="mt-2"
                  reviewTarget={
                    diff.filePath !== ""
                      ? {
                          reviewKey: diffReviewKey(seat.seatId, diff.turnId ?? diff.id, diff.filePath),
                          title: pathBasename(diff.filePath),
                          relPath: diff.filePath,
                          projectId: seat.projectId,
                        }
                      : undefined
                  }
                />
              </details>
            );
          })}
        </section>
      ) : null}
    </div>
  );
}
