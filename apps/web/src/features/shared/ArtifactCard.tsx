/**
 * Unified pinned artifact display card and list, shared across the Seat Inspector and Whiteboard.
 * Provides consistent provenance, metadata details, inline preview, HTML Rendered/Source viewing,
 * and a direct 1-click fullscreen button sharing a single lazy artifact fetch.
 */
import type { SeatInstance, WhiteboardArtifact } from "@acr/shared-types";
import {
  AtSign,
  ChevronDown,
  Copy,
  Eye,
  EyeOff,
  FileAudio,
  FileBox,
  FileCode2,
  FileImage,
  FileText,
  FileVideo,
  GitCommitHorizontal,
  Globe,
  Maximize2,
} from "lucide-react";
import type { ReactElement, ReactNode } from "react";
import { Fragment, useMemo, useReducer } from "react";

import { useI18n } from "../../i18n";
import { useGuildStore, useUiStore } from "../../stores";
import { CharacterPortraitFrame, GuildBadge, GuildButton, cx, seatVisualFamily } from "../../ui";
import type { HtmlViewMode } from "./artifactPreview";
import {
  ArtifactFullscreenModal,
  ArtifactPreviewBox,
  canOpenArtifactFullscreen,
  isHtmlArtifactMeta,
  useArtifactContent,
} from "./artifactPreview";
import { copyToClipboard } from "./clipboard";
import { formatBytes, useFormatters } from "./format";
import { mentionArtifactInChat } from "./mentionInChat";
import { openRichContextMenu } from "./RichContextMenu";
import { WorkspacePathButtons } from "./workspacePathActions";

export interface ArtifactViewState {
  previewOpen: boolean;
  fullscreenOpen: boolean;
  fullscreenMounted: boolean;
  detailsOpen: boolean;
  htmlMode: HtmlViewMode;
}

export type ArtifactViewAction =
  | { type: "toggle_preview" }
  | { type: "open_fullscreen" }
  | { type: "close_fullscreen" }
  | { type: "toggle_details" }
  | { type: "set_html_mode"; mode: HtmlViewMode };

export function initialArtifactViewState(): ArtifactViewState {
  return {
    previewOpen: false,
    fullscreenOpen: false,
    fullscreenMounted: false,
    detailsOpen: false,
    htmlMode: "rendered",
  };
}

export function artifactViewReducer(state: ArtifactViewState, action: ArtifactViewAction): ArtifactViewState {
  switch (action.type) {
    case "toggle_preview":
      return { ...state, previewOpen: !state.previewOpen };
    case "open_fullscreen":
      return { ...state, fullscreenOpen: true, fullscreenMounted: true };
    case "close_fullscreen":
      return { ...state, fullscreenOpen: false };
    case "toggle_details":
      return { ...state, detailsOpen: !state.detailsOpen };
    case "set_html_mode":
      return { ...state, htmlMode: action.mode };
  }
}

export function shouldLoadArtifactContent(state: ArtifactViewState): boolean {
  return state.previewOpen || state.fullscreenOpen;
}

export interface ResolvedArtifactProvenance {
  branch: string | null;
  commit: string | null;
  relPath: string;
  producer: string | null;
}

/** Normalizes repository vs generated provenance fields across wire and demo artifacts. */
export function resolveArtifactProvenance(artifact: WhiteboardArtifact): ResolvedArtifactProvenance {
  const provenance = artifact.provenance;
  if (provenance?.kind === "generated") {
    return {
      branch: null,
      commit: null,
      relPath: provenance.relPath || artifact.sourceRelPath,
      producer: provenance.producer,
    };
  }
  return {
    branch: provenance?.kind === "repository" ? provenance.branch : artifact.sourceBranch,
    commit: provenance?.kind === "repository" ? provenance.commitSha : artifact.sourceCommitSha,
    relPath: provenance?.relPath ?? artifact.sourceRelPath,
    producer: null,
  };
}

/** Returns pinned artifacts sorted newest-first without mutating the input array. */
export function sortArtifactsNewestFirst(artifacts: readonly WhiteboardArtifact[]): WhiteboardArtifact[] {
  return [...artifacts].sort((a, b) => b.createdAt.localeCompare(a.createdAt));
}

const MARKDOWN_EXT = /\.(md|markdown|mdx)$/i;
const CODE_MIME = /^(text\/(x-|javascript|typescript|css|jsx|yaml|csv)|application\/(json|xml|toml|sql))/i;

/** Kind glyph for an artifact (HTML, image, video, audio, Markdown, code, or other). */
export function ArtifactKindIcon({ artifact }: { artifact: WhiteboardArtifact }): ReactElement {
  const mime = artifact.mimeType.split(";")[0]?.trim().toLowerCase() ?? "";
  if (isHtmlArtifactMeta(mime, artifact.sourceRelPath)) {
    return <Globe size={16} aria-hidden="true" className="mt-0.5 flex-none text-sky-deep" />;
  }
  if (mime.startsWith("image/")) {
    return <FileImage size={16} aria-hidden="true" className="mt-0.5 flex-none text-lavender-deep" />;
  }
  if (mime.startsWith("video/")) {
    return <FileVideo size={16} aria-hidden="true" className="mt-0.5 flex-none text-rose-deep" />;
  }
  if (mime.startsWith("audio/")) {
    return <FileAudio size={16} aria-hidden="true" className="mt-0.5 flex-none text-amber-deep" />;
  }
  if (mime === "text/markdown" || MARKDOWN_EXT.test(artifact.sourceRelPath)) {
    return <FileText size={16} aria-hidden="true" className="mt-0.5 flex-none text-oak" />;
  }
  if (CODE_MIME.test(mime)) {
    return <FileCode2 size={16} aria-hidden="true" className="mt-0.5 flex-none text-oak" />;
  }
  return <FileBox size={16} aria-hidden="true" className="mt-0.5 flex-none text-oak" />;
}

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

function MetaRow({ label, children, mono = true }: { label: string; children: ReactNode; mono?: boolean }): ReactElement {
  return (
    <>
      <dt className="font-bold text-ink-muted">{label}</dt>
      <dd className={cx("min-w-0 break-all text-ink", mono && "font-mono")}>{children}</dd>
    </>
  );
}

export interface ArtifactCardProps {
  artifact: WhiteboardArtifact;
  /** Seat that pinned this artifact; pass `null` for Guild Master, or omit with `showPinnedBy={false}`. */
  pinnedBy?: SeatInstance | null;
  /** Render the pinned-by seat / timestamp row (default: true). */
  showPinnedBy?: boolean;
  /** Offer collapsible file metadata details (default: true). */
  showDetails?: boolean;
  /** Optional capability override (defaults to the active transport's `artifactPreview` flag). */
  canPreview?: boolean;
  /** Start with the inline preview open (a dedicated artifact tab). */
  defaultPreviewOpen?: boolean;
  className?: string;
}

export function ArtifactCard({
  artifact,
  pinnedBy = null,
  showPinnedBy = true,
  showDetails = true,
  canPreview: canPreviewOverride,
  defaultPreviewOpen = false,
  className,
}: ArtifactCardProps): ReactElement {
  const { t, locale } = useI18n();
  const { relative } = useFormatters();
  const storeCanPreview = useGuildStore((state) => state.capabilities.artifactPreview);
  // Only the campus shell hosts the workbench whose conversations an artifact can be mentioned in.
  const canMention = useUiStore((state) => state.workbenchHosted);
  const canPreview = canPreviewOverride ?? storeCanPreview;
  const [view, dispatch] = useReducer(artifactViewReducer, defaultPreviewOpen, (open) => ({ ...initialArtifactViewState(), previewOpen: open }));
  const active = canPreview && shouldLoadArtifactContent(view);
  const content = useArtifactContent(artifact, active);
  const { branch, commit, relPath, producer } = resolveArtifactProvenance(artifact);
  const allowFullscreen = canPreview && canOpenArtifactFullscreen(artifact, active ? content : undefined);
  const isHtml = isHtmlArtifactMeta(artifact.mimeType, relPath);

  return (
    <li
      onContextMenu={(event) => openRichContextMenu(event, { kind: "artifact", artifactId: artifact.artifactId, projectId: artifact.projectId, artifact })}
      className={cx("flex flex-col gap-2 rounded-2xl border-2 border-gold/60 bg-parchment-elevated p-2.5", className)}
    >
      <header className="flex items-start gap-2">
        <ArtifactKindIcon artifact={artifact} />
        <h4 className="pcr-display min-w-0 flex-1 break-words text-[13.5px] leading-snug text-ink">{artifact.title}</h4>
        <GuildBadge size="sm" tone="neutral" variant="outline">{formatBytes(locale, artifact.byteSize)}</GuildBadge>
        <GuildBadge size="sm" tone={isHtml ? "mint" : "sky"} variant="outline" className="font-mono">
          {artifact.mimeType}
        </GuildBadge>
      </header>
      <p className="flex min-w-0 items-start gap-1.5 text-[11.5px] text-ink-soft" title={relPath}>
        <GitCommitHorizontal size={13} aria-hidden="true" className="mt-0.5 flex-none" />
        <span className="min-w-0 break-words font-mono">
          {producer !== null
            ? t("artifacts.generated", { producer })
            : t("artifacts.repo", {
                branch: branch ?? "-",
                commit: commit && /^[0-9a-f]{9,}$/i.test(commit) ? commit.slice(0, 8) : (commit || "-"),
              })}
          {" · "}
          <BreakablePath path={relPath} />
        </span>
      </p>
      {showPinnedBy ? (
        <div className="flex items-center gap-2 text-[12px]">
          {pinnedBy ? (
            <>
              <CharacterPortraitFrame
                family={seatVisualFamily(pinnedBy)}
                name={pinnedBy.displayName}
                seatRole={pinnedBy.seatRole}
                size={24}
                showCrown={false}
                framed={false}
              />
              <span className="min-w-0 truncate text-ink-soft">{t("whiteboard.artifacts.pinnedBy", { name: pinnedBy.displayName })}</span>
            </>
          ) : (
            <span className="text-ink-muted">{t("whiteboard.artifacts.pinnedByGuild")}</span>
          )}
          <span className="ms-auto flex-none text-[11px] text-ink-muted">{relative(artifact.createdAt)}</span>
        </div>
      ) : null}
      <div className="flex flex-wrap items-center gap-1.5">
        {canPreview ? (
          <GuildButton
            size="xs"
            variant={view.previewOpen ? "sky" : "ghost"}
            leadingIcon={view.previewOpen ? <EyeOff /> : <Eye />}
            aria-expanded={view.previewOpen}
            onClick={() => dispatch({ type: "toggle_preview" })}
          >
            {view.previewOpen ? t("whiteboard.artifacts.hidePreview") : t("whiteboard.artifacts.preview")}
          </GuildButton>
        ) : null}
        {allowFullscreen ? (
          <GuildButton
            size="xs"
            variant="ghost"
            leadingIcon={<Maximize2 />}
            aria-label={t("whiteboard.artifacts.openFullscreen")}
            title={t("whiteboard.artifacts.openFullscreen")}
            onClick={() => dispatch({ type: "open_fullscreen" })}
          >
            {t("whiteboard.artifacts.fullscreen")}
          </GuildButton>
        ) : null}
        {showDetails ? (
          <GuildButton
            size="xs"
            variant="ghost"
            aria-expanded={view.detailsOpen}
            trailingIcon={<ChevronDown className={cx("transition-transform", view.detailsOpen && "rotate-180")} />}
            onClick={() => dispatch({ type: "toggle_details" })}
          >
            {view.detailsOpen ? t("whiteboard.artifacts.hide") : t("whiteboard.artifacts.details")}
          </GuildButton>
        ) : null}
        <GuildButton size="xs" variant="ghost" leadingIcon={<Copy />} onClick={() => copyToClipboard(relPath)}>
          {t("whiteboard.artifacts.copyPath")}
        </GuildButton>
        <WorkspacePathButtons
          target={
            artifact.provenance?.kind !== "generated" && relPath
              ? { projectId: artifact.projectId, relPath, seatId: artifact.pinnedBySeatId ?? undefined }
              : null
          }
        />
        {canMention ? (
          <GuildButton size="xs" variant="ghost" leadingIcon={<AtSign />} onClick={() => mentionArtifactInChat(artifact)}>
            {t("artifacts.mentionInChat")}
          </GuildButton>
        ) : null}
        {!showPinnedBy ? (
          <span className="ms-auto text-[11.5px] text-ink-muted">{relative(artifact.createdAt)}</span>
        ) : null}
      </div>
      {canPreview && view.previewOpen ? (
        <ArtifactPreviewBox
          artifact={artifact}
          content={content}
          htmlMode={view.htmlMode}
          onHtmlModeChange={(mode) => dispatch({ type: "set_html_mode", mode })}
          fullscreenActive={view.fullscreenOpen}
          onRequestFullscreen={() => dispatch({ type: "open_fullscreen" })}
          showExpandButton={false}
        />
      ) : null}
      {showDetails && view.detailsOpen ? (
        <dl className="grid grid-cols-[auto_1fr] gap-x-3 gap-y-1 text-[12px]">
          <MetaRow label={t("whiteboard.artifacts.size")}>
            {t("approvals.bytes", { size: artifact.byteSize })}
          </MetaRow>
          <MetaRow label={t("whiteboard.artifacts.mime")}>{artifact.mimeType}</MetaRow>
          {producer !== null ? (
            <MetaRow label={t("whiteboard.artifacts.producer")} mono={false}>{producer}</MetaRow>
          ) : (
            <>
              <MetaRow label={t("whiteboard.artifacts.branch")}>{branch ?? "-"}</MetaRow>
              <MetaRow label={t("whiteboard.artifacts.commit")}>{commit ?? "-"}</MetaRow>
            </>
          )}
          <MetaRow label={t("whiteboard.artifacts.path")}>{relPath}</MetaRow>
          <MetaRow label={t("whiteboard.artifacts.createdAt")} mono={false}>
            {new Date(artifact.createdAt).toLocaleString(locale)}
          </MetaRow>
        </dl>
      ) : null}
      {canPreview && view.fullscreenMounted ? (
        <ArtifactFullscreenModal
          artifact={artifact}
          content={content}
          open={view.fullscreenOpen}
          onClose={() => dispatch({ type: "close_fullscreen" })}
          subtitle={relPath}
          htmlMode={view.htmlMode}
          onHtmlModeChange={(mode) => dispatch({ type: "set_html_mode", mode })}
        />
      ) : null}
    </li>
  );
}

export interface ArtifactListProps {
  artifacts: readonly WhiteboardArtifact[];
  seatsById?: ReadonlyMap<string, SeatInstance>;
  showPinnedBy?: boolean;
  showDetails?: boolean;
  canPreview?: boolean;
  emptyMessage?: string;
  ariaLabel?: string;
  className?: string;
}

export function ArtifactList({
  artifacts,
  seatsById: providedSeatsById,
  showPinnedBy = true,
  showDetails = true,
  canPreview,
  emptyMessage,
  ariaLabel,
  className,
}: ArtifactListProps): ReactElement | null {
  const storeSeats = useGuildStore((state) => state.snapshot?.seats);
  const seatsById = useMemo(
    () => providedSeatsById ?? new Map((storeSeats ?? []).map((seat) => [seat.seatId, seat])),
    [providedSeatsById, storeSeats],
  );
  const sorted = useMemo(() => sortArtifactsNewestFirst(artifacts), [artifacts]);

  if (sorted.length === 0) {
    return emptyMessage ? <p className="py-10 text-center text-[13px] text-ink-muted">{emptyMessage}</p> : null;
  }

  return (
    <ul aria-label={ariaLabel} className={cx("flex flex-col gap-2", className)}>
      {sorted.map((artifact) => (
        <ArtifactCard
          key={artifact.artifactId}
          artifact={artifact}
          pinnedBy={artifact.pinnedBySeatId && !(artifact.provenance?.kind === "generated" && artifact.provenance.producer === "guild")
            ? (seatsById.get(artifact.pinnedBySeatId) ?? null) : null}
          showPinnedBy={showPinnedBy}
          showDetails={showDetails}
          canPreview={canPreview}
        />
      ))}
    </ul>
  );
}
