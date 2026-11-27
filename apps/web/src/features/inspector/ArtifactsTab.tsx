/** Recent diffs from this seat's threads + the pod's immutable SHA-256 pinned artifacts. */
import type { SeatInstance, WhiteboardArtifact } from "@acr/shared-types";
import { Copy, FileCode2, Pin } from "lucide-react";
import type { ReactElement } from "react";
import { Fragment, useMemo } from "react";

import { useI18n } from "../../i18n";
import type { ChatDiffEntry } from "../../services";
import { useGuildStore } from "../../stores";
import { GuildBadge, GuildButton } from "../../ui";
import { copyToClipboard } from "../shared/clipboard";
import { DiffBlock, diffStats } from "../shared/DiffBlock";
import { shortHash, useFormatters } from "../shared/format";

function BreakablePath({ path }: { path: string }): ReactElement {
  const segments = path.split("/");
  return (
    <>
      {segments.map((segment, index) => (
        <Fragment key={index}>
          {index > 0 ? (
            <>
              /<wbr />
            </>
          ) : null}
          {segment}
        </Fragment>
      ))}
    </>
  );
}

function ArtifactRow({ artifact }: { artifact: WhiteboardArtifact }): ReactElement {
  const { t } = useI18n();
  const { compact, relative } = useFormatters();
  const provenance = artifact.provenance;
  return (
    <li className="flex flex-col gap-1 rounded-2xl border-2 border-gold/60 bg-parchment-elevated p-3">
      <div className="flex items-center gap-2">
        <Pin size={14} aria-hidden="true" className="flex-none text-rose-deep" />
        <span className="pcr-display min-w-0 flex-1 truncate text-[13.5px] text-ink">{artifact.title}</span>
        <GuildBadge size="sm" tone="neutral" variant="outline">{artifact.mimeType}</GuildBadge>
      </div>
      <div className="flex flex-wrap items-center gap-1.5">
        <GuildBadge size="sm" tone="mint" title={artifact.sha256} className="font-mono">
          {t("artifacts.sha")} {shortHash(artifact.sha256)}
        </GuildBadge>
        <GuildButton size="xs" variant="ghost" iconOnly aria-label={t("artifacts.copySha")} onClick={() => copyToClipboard(artifact.sha256)}>
          <Copy />
        </GuildButton>
        <span className="text-[12px] text-ink-muted">{compact(artifact.byteSize)}B · {relative(artifact.createdAt)}</span>
      </div>
      <p className="break-words font-mono text-[11.5px] text-ink-soft">
        {provenance?.kind === "generated"
          ? t("artifacts.generated", { producer: provenance.producer })
          : t("artifacts.repo", { branch: artifact.sourceBranch ?? "-", commit: (artifact.sourceCommitSha ?? "").slice(0, 8) || "-" })}
        {" · "}
        <BreakablePath path={artifact.sourceRelPath} />
      </p>
    </li>
  );
}

export interface ArtifactsTabProps {
  seat: SeatInstance;
}

export function ArtifactsTab({ seat }: ArtifactsTabProps): ReactElement {
  const { t } = useI18n();
  const chatByThread = useGuildStore((state) => state.chatByThread);
  const board = useGuildStore((state) => state.whiteboardsByProject[seat.projectId]);
  const diffs = useMemo(() => {
    const ownThreads = Object.entries(chatByThread).filter(
      ([key]) => key === seat.seatId || key.startsWith(`child:${seat.seatId}:`),
    );
    return ownThreads
      .flatMap(([, entries]) => entries)
      .filter((entry): entry is ChatDiffEntry => entry.kind === "diff")
      .sort((a, b) => b.createdAt.localeCompare(a.createdAt));
  }, [chatByThread, seat.seatId]);
  const artifacts = board?.artifacts ?? [];

  if (diffs.length === 0 && artifacts.length === 0) {
    return <p className="py-10 text-center text-[13px] text-ink-muted">{t("artifacts.empty")}</p>;
  }

  return (
    <div className="flex flex-col gap-4">
      {artifacts.length > 0 ? (
        <section className="flex flex-col gap-2">
          <h3 className="pcr-display text-[13px] text-ink-soft">{t("artifacts.pinned")}</h3>
          <ul className="flex flex-col gap-2">
            {artifacts.map((artifact) => (
              <ArtifactRow key={artifact.artifactId} artifact={artifact} />
            ))}
          </ul>
        </section>
      ) : null}
      {diffs.length > 0 ? (
        <section className="flex flex-col gap-2">
          <h3 className="pcr-display text-[13px] text-ink-soft">{t("artifacts.diffs")}</h3>
          {diffs.map((diff) => {
            const stats = diffStats(diff.unifiedDiff);
            return (
              <details key={diff.id} className="rounded-2xl border-2 border-gold/60 bg-parchment-elevated p-2">
                <summary className="flex cursor-pointer items-center gap-2 px-1 text-[12.5px]">
                  <FileCode2 size={14} aria-hidden="true" className="flex-none text-oak" />
                  <span className="min-w-0 flex-1 truncate font-mono font-bold text-ink">{diff.filePath}</span>
                  <span className="font-mono font-bold text-mint-deep">{t("chat.diff.stats", { added: stats.added, removed: stats.removed })}</span>
                </summary>
                <DiffBlock unifiedDiff={diff.unifiedDiff} className="mt-2" />
              </details>
            );
          })}
        </section>
      ) : null}
    </div>
  );
}
