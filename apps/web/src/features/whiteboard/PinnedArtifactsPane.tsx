/**
 * Immutable SHA-256 content-addressed artifacts: short/full digest (copyable), size, MIME, source
 * branch / commit / path, pinned-by seat, and an expandable metadata + blob-access detail view.
 */
import type { SeatInstance, WhiteboardArtifact } from "@acr/shared-types";
import { ChevronDown, Copy, FileBox, GitCommitHorizontal, LockKeyhole } from "lucide-react";
import type { ReactElement, ReactNode } from "react";
import { useMemo, useState } from "react";

import { useI18n } from "../../i18n";
import type { WhiteboardSnapshot } from "../../services";
import { useGuildStore } from "../../stores";
import { CharacterPortraitFrame, GuildBadge, GuildButton, cx } from "../../ui";
import { copyToClipboard } from "../shared/clipboard";
import { formatBytes, shortHash, useFormatters } from "../shared/format";
import { OakConsole } from "../shared/OakConsole";

function MetaRow({ label, children, mono = true }: { label: string; children: ReactNode; mono?: boolean }): ReactElement {
  return (
    <>
      <dt className="font-bold text-ink-muted">{label}</dt>
      <dd className={cx("min-w-0 break-all text-ink", mono && "font-mono")}>{children}</dd>
    </>
  );
}

function ArtifactCard({ artifact, pinnedBy }: { artifact: WhiteboardArtifact; pinnedBy: SeatInstance | null }): ReactElement {
  const { t, locale } = useI18n();
  const { relative } = useFormatters();
  const [expanded, setExpanded] = useState(false);
  const provenance = artifact.provenance;
  const branch = provenance?.kind === "repository" ? provenance.branch : artifact.sourceBranch;
  const commit = provenance?.kind === "repository" ? provenance.commitSha : artifact.sourceCommitSha;
  const relPath = provenance?.relPath ?? artifact.sourceRelPath;

  return (
    <li className="flex flex-col gap-2 rounded-2xl border-2 border-gold/60 bg-parchment-elevated p-2.5">
      <header className="flex items-start gap-2">
        <FileBox size={16} aria-hidden="true" className="mt-0.5 flex-none text-oak" />
        <h4 className="pcr-display min-w-0 flex-1 break-words text-[13.5px] leading-snug text-ink">{artifact.title}</h4>
        <GuildBadge size="sm" tone="neutral" variant="outline" icon={<LockKeyhole size={11} strokeWidth={2.6} />} title={t("whiteboard.artifacts.immutableHint")}>
          {t("whiteboard.artifacts.immutable")}
        </GuildBadge>
      </header>
      <div className="flex flex-wrap items-center gap-1.5">
        <GuildBadge size="sm" tone="mint" title={artifact.sha256} className="font-mono">
          {t("artifacts.sha")} {shortHash(artifact.sha256)}
        </GuildBadge>
        <GuildButton size="xs" variant="ghost" iconOnly aria-label={t("artifacts.copySha")} onClick={() => copyToClipboard(artifact.sha256)}>
          <Copy />
        </GuildButton>
        <GuildBadge size="sm" tone="neutral" variant="outline">{formatBytes(locale, artifact.byteSize)}</GuildBadge>
        <GuildBadge size="sm" tone="sky" variant="outline" className="font-mono">{artifact.mimeType}</GuildBadge>
      </div>
      <p className="flex min-w-0 items-center gap-1.5 text-[11.5px] text-ink-soft">
        <GitCommitHorizontal size={13} aria-hidden="true" className="flex-none" />
        <span className="min-w-0 truncate font-mono" title={relPath}>
          {provenance?.kind === "generated"
            ? t("artifacts.generated", { producer: provenance.producer })
            : t("artifacts.repo", { branch: branch ?? "-", commit: (commit ?? "").slice(0, 8) || "-" })}
          {" · "}
          {relPath}
        </span>
      </p>
      <div className="flex items-center gap-2 text-[12px]">
        {pinnedBy ? (
          <>
            <CharacterPortraitFrame family={pinnedBy.canonicalModelFamily} name={pinnedBy.displayName} seatRole={pinnedBy.seatRole} size={24} showCrown={false} framed={false} />
            <span className="min-w-0 truncate text-ink-soft">{t("whiteboard.artifacts.pinnedBy", { name: pinnedBy.displayName })}</span>
          </>
        ) : (
          <span className="text-ink-muted">{t("whiteboard.artifacts.pinnedByGuild")}</span>
        )}
        <span className="ms-auto flex-none text-[11px] text-ink-muted">{relative(artifact.createdAt)}</span>
      </div>
      <GuildButton
        size="xs"
        variant="ghost"
        aria-expanded={expanded}
        trailingIcon={<ChevronDown className={cx("transition-transform", expanded && "rotate-180")} />}
        onClick={() => setExpanded((value) => !value)}
        className="self-start"
      >
        {expanded ? t("whiteboard.artifacts.hide") : t("whiteboard.artifacts.details")}
      </GuildButton>
      {expanded ? (
        <div className="flex flex-col gap-2">
          <dl className="grid grid-cols-[auto_1fr] gap-x-3 gap-y-1 text-[12px]">
            <MetaRow label={t("whiteboard.artifacts.id")}>{artifact.artifactId}</MetaRow>
            <MetaRow label={t("whiteboard.artifacts.size")}>
              {t("approvals.bytes", { size: artifact.byteSize })}
            </MetaRow>
            <MetaRow label={t("whiteboard.artifacts.mime")}>{artifact.mimeType}</MetaRow>
            <MetaRow label={t("whiteboard.artifacts.branch")}>{branch ?? "-"}</MetaRow>
            <MetaRow label={t("whiteboard.artifacts.commit")}>{commit ?? "-"}</MetaRow>
            <MetaRow label={t("whiteboard.artifacts.path")}>{relPath}</MetaRow>
            <MetaRow label={t("whiteboard.artifacts.createdAt")} mono={false}>
              {new Date(artifact.createdAt).toLocaleString(locale)}
            </MetaRow>
          </dl>
          <OakConsole wrap label={t("whiteboard.artifacts.digest")}>
            {artifact.sha256}
          </OakConsole>
          <div className="flex flex-wrap items-center gap-1.5">
            <GuildButton size="xs" variant="sky" leadingIcon={<Copy />} onClick={() => copyToClipboard(artifact.sha256)}>
              {t("whiteboard.artifacts.copyFull")}
            </GuildButton>
            <GuildButton size="xs" variant="ghost" leadingIcon={<Copy />} onClick={() => copyToClipboard(artifact.artifactId)}>
              {t("whiteboard.artifacts.copyId")}
            </GuildButton>
          </div>
          <p className="text-[11.5px] leading-snug text-ink-muted">{t("whiteboard.artifacts.blobHint")}</p>
        </div>
      ) : null}
    </li>
  );
}

export function PinnedArtifactsPane({ board }: { board: WhiteboardSnapshot | undefined }): ReactElement {
  const { t } = useI18n();
  const seats = useGuildStore((state) => state.snapshot?.seats);
  const seatsById = useMemo(() => new Map((seats ?? []).map((seat) => [seat.seatId, seat])), [seats]);
  const artifacts = useMemo(() => [...(board?.artifacts ?? [])].sort((a, b) => b.createdAt.localeCompare(a.createdAt)), [board?.artifacts]);

  return (
    <div className="pcr-scroll min-h-[10rem] flex-1 overflow-y-auto px-1">
      {artifacts.length === 0 ? (
        <p className="py-10 text-center text-[13px] text-ink-muted">{t("whiteboard.artifacts.empty")}</p>
      ) : (
        <ul aria-label={t("whiteboard.pane.artifacts")} className="flex flex-col gap-2">
          {artifacts.map((artifact) => (
            <ArtifactCard
              key={artifact.artifactId}
              artifact={artifact}
              pinnedBy={artifact.pinnedBySeatId ? (seatsById.get(artifact.pinnedBySeatId) ?? null) : null}
            />
          ))}
        </ul>
      )}
    </div>
  );
}
