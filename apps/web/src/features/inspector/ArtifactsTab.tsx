/** What this agent changed (per file, by turn or uncommitted) + the pod's pinned artifacts with inline preview. */
import type { SeatInstance, WhiteboardArtifact } from "@acr/shared-types";
import { Copy, Eye, EyeOff, FileCode2, Pin } from "lucide-react";
import type { ReactElement } from "react";
import { Fragment, useMemo, useState } from "react";

import { useI18n } from "../../i18n";
import type { ChatDiffEntry } from "../../services";
import { useGuildStore } from "../../stores";
import { GuildBadge, GuildButton } from "../../ui";
import { ArtifactPreviewBox } from "../shared/artifactPreview";
import { copyToClipboard } from "../shared/clipboard";
import { DiffBlock, diffStats } from "../shared/DiffBlock";
import { formatBytes, useFormatters } from "../shared/format";
import { ChangesSection } from "./ChangesSection";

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
  const { t, locale } = useI18n();
  const { relative } = useFormatters();
  const canPreview = useGuildStore((state) => state.capabilities.artifactPreview);
  const [previewOpen, setPreviewOpen] = useState(false);
  const provenance = artifact.provenance;
  const relPath = provenance?.relPath ?? artifact.sourceRelPath;
  return (
    <li className="flex flex-col gap-1.5 rounded-2xl border-2 border-gold/60 bg-parchment-elevated p-3">
      <div className="flex items-center gap-2">
        <Pin size={14} aria-hidden="true" className="flex-none text-rose-deep" />
        <span className="pcr-display min-w-0 flex-1 truncate text-[13.5px] text-ink">{artifact.title}</span>
        <GuildBadge size="sm" tone="neutral" variant="outline">{artifact.mimeType}</GuildBadge>
      </div>
      <p className="break-words font-mono text-[11.5px] text-ink-soft">
        {provenance?.kind === "generated"
          ? t("artifacts.generated", { producer: provenance.producer })
          : t("artifacts.repo", { branch: artifact.sourceBranch ?? "-", commit: (artifact.sourceCommitSha ?? "").slice(0, 8) || "-" })}
        {" · "}
        <BreakablePath path={relPath} />
      </p>
      <div className="flex flex-wrap items-center gap-1.5">
        {canPreview ? (
          <GuildButton
            size="xs"
            variant={previewOpen ? "sky" : "ghost"}
            leadingIcon={previewOpen ? <EyeOff /> : <Eye />}
            aria-expanded={previewOpen}
            onClick={() => setPreviewOpen((open) => !open)}
          >
            {previewOpen ? t("whiteboard.artifacts.hidePreview") : t("whiteboard.artifacts.preview")}
          </GuildButton>
        ) : null}
        <GuildButton size="xs" variant="ghost" leadingIcon={<Copy />} onClick={() => copyToClipboard(relPath)}>
          {t("whiteboard.artifacts.copyPath")}
        </GuildButton>
        <span className="ms-auto text-[11.5px] text-ink-muted">
          {formatBytes(locale, artifact.byteSize)} · {relative(artifact.createdAt)}
        </span>
      </div>
      {canPreview && previewOpen ? <ArtifactPreviewBox artifact={artifact} /> : null}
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
  const artifacts = board?.artifacts ?? [];

  if (!reviewing && diffs.length === 0 && artifacts.length === 0) {
    return <p className="py-10 text-center text-[13px] text-ink-muted">{t("artifacts.empty")}</p>;
  }

  return (
    <div className="flex flex-col gap-4">
      {reviewing ? <ChangesSection seat={seat} /> : null}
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
      {!reviewing && diffs.length > 0 ? (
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
