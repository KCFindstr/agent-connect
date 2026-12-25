/**
 * Unified pinned artifact display card and list, shared across the Seat Inspector and Whiteboard.
 * The card shows provenance and a preview button; full screen, details and the path actions sit in
 * its `⋯` menu. The inline preview and the full screen view share one lazy artifact fetch.
 */
import type { SeatInstance, WhiteboardArtifact } from "@acr/shared-types";
import { Eye, EyeOff, GitCommitHorizontal, Info } from "lucide-react";
import type { ReactElement, ReactNode } from "react";
import { Fragment, useMemo, useReducer } from "react";

import { useI18n } from "../../i18n";
import { useGuildStore, useUserName } from "../../stores";
import type { GuildMenuItem } from "../../ui";
import { CharacterPortraitFrame, GuildButton, cx, seatVisualFamily } from "../../ui";
import type { HtmlViewMode } from "./artifactPreview";
import {
  ArtifactFullscreenModal,
  ArtifactPreviewBox,
  canOpenArtifactFullscreen,
  useArtifactContent,
} from "./artifactPreview";
import { FileKindIcon } from "./FileCard";
import { formatBytes, useFormatters } from "./format";
import { RichMenuButton, fullscreenMenuItem, openRichContextMenu } from "./RichContextMenu";
import type { RichMenuTarget } from "./richMenu";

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
  /** Seat that pinned this artifact; pass `null` for the user, or omit with `showPinnedBy={false}`. */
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
  const canPreview = canPreviewOverride ?? storeCanPreview;
  const userName = useUserName();
  const [view, dispatch] = useReducer(artifactViewReducer, defaultPreviewOpen, (open) => ({ ...initialArtifactViewState(), previewOpen: open }));
  const active = canPreview && shouldLoadArtifactContent(view);
  const content = useArtifactContent(artifact, active);
  const { branch, commit, relPath, producer } = resolveArtifactProvenance(artifact);
  const allowFullscreen = canPreview && canOpenArtifactFullscreen(artifact, active ? content : undefined);
  const menuTarget: RichMenuTarget = { kind: "artifact", artifactId: artifact.artifactId, projectId: artifact.projectId, artifact };
  const menuLead: GuildMenuItem[] = [];
  if (allowFullscreen) {
    menuLead.push(fullscreenMenuItem(t, () => dispatch({ type: "open_fullscreen" })));
  }
  if (showDetails) {
    menuLead.push({
      id: "details",
      label: view.detailsOpen ? t("whiteboard.artifacts.hide") : t("whiteboard.artifacts.details"),
      icon: <Info size={13} className="text-oak" />,
      onSelect: () => dispatch({ type: "toggle_details" }),
    });
  }

  return (
    <li
      onContextMenu={(event) => openRichContextMenu(event, menuTarget, { lead: menuLead })}
      className={cx("flex flex-col gap-2 rounded-2xl border-2 border-gold/60 bg-parchment-elevated p-2.5", className)}
    >
      <header data-touch-menu="" className="flex items-start gap-2">
        <FileKindIcon mime={artifact.mimeType} name={artifact.sourceRelPath} size={16} className="mt-0.5" />
        <h4 className="pcr-display min-w-0 flex-1 break-words text-[13.5px] leading-snug text-ink">{artifact.title}</h4>
        <span className="mt-0.5 flex-none text-[11px] text-ink-muted" title={artifact.mimeType}>{formatBytes(locale, artifact.byteSize)}</span>
        <RichMenuButton target={menuTarget} omit={["openPreview"]} lead={menuLead} />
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
      <div className="flex min-w-0 items-center gap-2 text-[12px]">
        {!showPinnedBy ? null : pinnedBy ? (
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
          <span className="min-w-0 truncate text-ink-muted">{t("whiteboard.artifacts.pinnedBy", { name: userName })}</span>
        )}
        <span className="flex-none text-[11px] text-ink-muted">{relative(artifact.createdAt)}</span>
        {canPreview ? (
          <GuildButton
            size="xs"
            variant={view.previewOpen ? "sky" : "ghost"}
            leadingIcon={view.previewOpen ? <EyeOff /> : <Eye />}
            aria-expanded={view.previewOpen}
            onClick={() => dispatch({ type: "toggle_preview" })}
            className="ms-auto flex-none"
          >
            {view.previewOpen ? t("whiteboard.artifacts.hidePreview") : t("whiteboard.artifacts.preview")}
          </GuildButton>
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
