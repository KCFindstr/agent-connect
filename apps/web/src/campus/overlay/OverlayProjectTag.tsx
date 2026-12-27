import type { ProjectId } from "@acr/shared-types";
import { ArrowRight, BellRing, Coins, Folder, FolderTree, GitBranch, Hourglass, ScrollText, Settings, Users } from "lucide-react";
import type { ReactElement } from "react";
import { useId } from "react";

import { formatUsd } from "../../features/shared/format";
import { useI18n } from "../../i18n";
import { CollaborationModeChip, PodShapeGlyph, cx } from "../../ui";
import type { OverlayStateTone, ProjectTagOverlayItem } from "../types";

export interface OverlayProjectTagProps {
  item: ProjectTagOverlayItem;
  onOpenProjectShowcase: (projectId: ProjectId, clientX: number, clientY: number) => void;
  onOpenProjectSettings?: (projectId: ProjectId) => void;
  onProjectContextMenu?: (projectId: ProjectId, clientX: number, clientY: number) => void;
  /** Pointer enter / leave, so crossing from the carpet onto the card keeps it open. */
  onHoverChange: (projectId: ProjectId | null) => void;
}

const MAX_LISTED_SEATS = 3;

const SEAT_DOT: Readonly<Record<OverlayStateTone, string>> = {
  sleeping: "bg-lavender",
  ready: "bg-mint",
  working: "bg-sky",
  alert: "bg-rose",
};

/**
 * Warm PCR Guild Project Dossier Card anchored beside the hovered Project Carpet.
 * Uses phrasing content inside `<button>` with an `aria-describedby` telemetry summary, and stays
 * stationary on hover so the painted card never drifts outside its verified collision box.
 */
export function OverlayProjectTag({ item, onOpenProjectShowcase, onOpenProjectSettings, onProjectContextMenu, onHoverChange }: OverlayProjectTagProps): ReactElement {
  const { t, locale } = useI18n();
  const descriptionId = useId();
  const visibleSeats = item.seatSummaries.slice(0, MAX_LISTED_SEATS);
  const extraSeatCount = Math.max(0, item.seatSummaries.length - visibleSeats.length);

  const hasTelemetryRow =
    item.gitBranch !== null || item.activeWorktreeCount !== null || item.openQuestCount !== null;

  const crewSummaryLabel =
    item.activeSeatCount !== null
      ? t("campus.projectTag.crew", { active: item.activeSeatCount, total: item.totalSeatCount })
      : item.totalSeatCount === 1
        ? t("campus.projectTag.seatedOne")
        : t("campus.projectTag.seated", { count: item.totalSeatCount });

  const spendLabel =
    item.spendTodayUsd !== null && item.spendTodayUsd > 0 ? t("campus.projectTag.spendToday", { spent: formatUsd(locale, item.spendTodayUsd) }) : null;
  const turnsLabel =
    item.turnsThisHour === null || item.turnsThisHour <= 0
      ? null
      : item.turnsThisHour === 1
        ? t("campus.projectTag.turnOne")
        : t("campus.projectTag.turnsThisHour", { used: item.turnsThisHour });

  const worktreeLabel =
    item.activeWorktreeCount === 1
      ? t("campus.projectTag.worktreeOne")
      : t("campus.projectTag.worktrees", { count: item.activeWorktreeCount ?? 0 });

  const questLabel =
    item.openQuestCount === 1
      ? t("campus.projectTag.questOne")
      : t("campus.projectTag.quests", { count: item.openQuestCount ?? 0 });

  const summaryParts = [
    t(`collaborationMode.${item.collaborationMode}`),
    ...(item.gitBranch ? [t("showcase.hero.branch", { branch: item.gitBranch })] : []),
    ...(item.activeWorktreeCount !== null ? [worktreeLabel] : []),
    ...(item.openQuestCount !== null ? [questLabel] : []),
    crewSummaryLabel,
    ...(item.pendingApprovalCount > 0 ? [t("campus.projectTag.awaitingSeal", { count: item.pendingApprovalCount })] : []),
    ...(spendLabel ? [spendLabel] : []),
    ...(turnsLabel ? [turnsLabel] : []),
  ];

  return (
    <div
      onPointerEnter={() => onHoverChange(item.projectId)}
      onPointerLeave={() => onHoverChange(null)}
      onContextMenu={(event) => {
        if (!onProjectContextMenu) return;
        event.preventDefault();
        const bounds = event.currentTarget.getBoundingClientRect();
        onProjectContextMenu(item.projectId, event.clientX || bounds.left, event.clientY || bounds.bottom);
      }}
      className={cx(
        "pcr-project-tag-card group pointer-events-auto flex w-[min(276px,var(--overlay-max-w,276px))] -translate-x-1/2 flex-col overflow-hidden rounded-2xl",
        "border-2 border-gold-deep bg-parchment-elevated text-left text-ink shadow-lg",
        "transition-[border-color,box-shadow] hover:border-oak hover:shadow-xl",
      )}
    >
      <span id={descriptionId} className="sr-only">
        {summaryParts.join(" · ")}
      </span>

      <button
        type="button"
        onClick={(event) => onOpenProjectShowcase(item.projectId, event.clientX, event.clientY)}
        aria-label={t("campus.projectTag.open", { name: item.name })}
        aria-describedby={descriptionId}
        className="flex w-full cursor-pointer flex-col text-left outline-none focus-visible:ring-[3px] focus-visible:ring-inset focus-visible:ring-sky"
      >

      {/* Warm wood & gold dossier header */}
      <span className="flex items-start gap-2 border-b border-gold/55 bg-gradient-to-b from-gold-hi/40 via-vellum/85 to-vellum/60 px-3 py-2">
        <PodShapeGlyph
          pod={{ name: item.name, accentColor: item.accentColor, shapeGlyph: item.shapeGlyph }}
          size={24}
          className="mt-0.5 flex-none"
        />
        <span className="flex min-w-0 flex-1 flex-col gap-1">
          <span className="truncate font-display text-[12.5px] font-extrabold leading-[1.25] text-ink">{item.name}</span>
          <span className="flex min-w-0 flex-wrap items-center gap-1.5">
            <CollaborationModeChip
              mode={item.collaborationMode}
              size="sm"
              className="shrink-0 !px-1.5 !py-0.5 !text-[10px] !leading-none"
            />
            {item.repoBasename ? (
              <span className="inline-flex min-w-0 items-center gap-1 font-mono text-[10px] font-bold text-ink-muted">
                <Folder aria-hidden="true" size={10} className="flex-none text-oak" />
                <span className="truncate">{item.repoBasename}</span>
              </span>
            ) : null}
          </span>
        </span>
      </span>

      {/* Multi-line scannable telemetry body */}
      <span className="flex flex-col gap-1.5 px-3 py-2">
        {hasTelemetryRow ? (
          <span className="flex flex-wrap items-center gap-x-2 gap-y-1 text-[10.5px] font-bold text-ink-soft">
            {item.gitBranch ? (
              <span
                title={t("showcase.hero.branch", { branch: item.gitBranch })}
                className="inline-flex max-w-full items-center gap-1 rounded-md border border-lavender/45 bg-lavender/20 px-1.5 py-0.5 font-mono text-[10px] font-bold text-ink"
              >
                <GitBranch aria-hidden="true" size={10} className="flex-none text-lavender-deep" />
                <span className="truncate">{item.gitBranch}</span>
              </span>
            ) : null}
            {item.activeWorktreeCount !== null ? (
              <span className="inline-flex items-center gap-1 tabular-nums text-ink-muted">
                <FolderTree aria-hidden="true" size={10} className="flex-none text-sky-deep" />
                <span>{worktreeLabel}</span>
              </span>
            ) : null}
            {item.openQuestCount !== null ? (
              <span className="inline-flex items-center gap-1 tabular-nums text-ink-muted">
                <ScrollText aria-hidden="true" size={10} className="flex-none text-gold-deep" />
                <span>{questLabel}</span>
              </span>
            ) : null}
          </span>
        ) : null}

        {/* Crew summary + highlighted pending seal pill */}
        <span className="flex flex-col gap-1">
          <span className="flex min-w-0 items-center gap-1.5 text-[11px] font-bold text-ink-soft">
            <Users aria-hidden="true" size={11} className="flex-none text-mint-deep" />
            <span className="flex-none tabular-nums text-ink">{crewSummaryLabel}</span>
            {visibleSeats.length > 0 ? (
              <>
                <span aria-hidden="true" className="text-ink-muted">
                  ·
                </span>
                <span className="flex min-w-0 flex-1 items-center gap-1.5 overflow-hidden">
                  {visibleSeats.map((seat) => (
                    <span key={seat.seatId} className="inline-flex min-w-0 items-center gap-1 text-[10.5px] font-semibold text-ink-muted">
                      <span aria-hidden="true" className={cx("size-1.5 flex-none rounded-full ring-1 ring-ink/25", SEAT_DOT[seat.stateTone])} />
                      <span className="truncate">{seat.displayName}</span>
                    </span>
                  ))}
                  {extraSeatCount > 0 ? (
                    <span className="flex-none text-[10px] font-extrabold text-ink-muted">
                      {t("campus.projectTag.moreSeats", { count: extraSeatCount })}
                    </span>
                  ) : null}
                </span>
              </>
            ) : (
              <span className="truncate text-[10.5px] font-semibold text-ink-muted">{t("campus.projectTag.noCrew")}</span>
            )}
          </span>

          {item.pendingApprovalCount > 0 ? (
            <span className="flex">
              <span
                className="inline-flex items-center gap-1.5 rounded-pill border border-rose-deep/50 bg-rose/15 px-2 py-0.5 font-display text-[10.5px] font-extrabold leading-tight text-rose-deep"
              >
                <span aria-hidden="true" className="size-1.5 flex-none rounded-full bg-rose animate-pcr-pulse-halo" />
                <BellRing aria-hidden="true" size={10} className="flex-none" />
                <span className="tabular-nums">{t("campus.projectTag.awaitingSeal", { count: item.pendingApprovalCount })}</span>
              </span>
            </span>
          ) : null}
        </span>

        {/* Optional compact usage row */}
        {spendLabel || turnsLabel ? (
          <span className="flex flex-wrap items-center gap-x-2.5 gap-y-0.5 border-t border-gold/25 pt-1.5 text-[10.5px] font-semibold tabular-nums text-ink-muted">
            {spendLabel ? (
              <span className="inline-flex items-center gap-1">
                <Coins aria-hidden="true" size={10} className="flex-none text-gold-deep" />
                <span>{spendLabel}</span>
              </span>
            ) : null}
            {turnsLabel ? (
              <span className="inline-flex items-center gap-1">
                <Hourglass aria-hidden="true" size={10} className="flex-none text-sky-deep" />
                <span>{turnsLabel}</span>
              </span>
            ) : null}
          </span>
        ) : null}
      </span>

      </button>

      {/* Footer action bar: Project Talk + direct Project Settings button */}
      <div className="flex items-center justify-between gap-1.5 border-t border-gold/35 bg-vellum/55 px-2.5 py-1.5 font-display text-[10.5px] font-extrabold text-ink-soft">
        <button
          type="button"
          onClick={(event) => onOpenProjectShowcase(item.projectId, event.clientX, event.clientY)}
          className="inline-flex min-w-0 cursor-pointer items-center gap-1 rounded-sm px-1 py-0.5 text-left transition-colors hover:text-ink focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-sky"
        >
          <span className="truncate">{t("projectTalk.title")}</span>
          <ArrowRight
            aria-hidden="true"
            size={12}
            className="flex-none text-gold-deep transition-transform group-hover:translate-x-0.5"
          />
        </button>
        {onOpenProjectSettings ? (
          <button
            type="button"
            onClick={() => onOpenProjectSettings(item.projectId)}
            className="inline-flex flex-none cursor-pointer items-center gap-1 rounded-md border border-gold/55 bg-parchment-elevated/85 px-2 py-0.5 text-[10.5px] font-extrabold text-ink transition-colors hover:border-gold-deep hover:bg-parchment-elevated focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-sky"
          >
            <Settings aria-hidden="true" size={11} className="flex-none text-gold-deep" />
            <span>{t("projectTalk.openSettings")}</span>
          </button>
        ) : null}
      </div>
    </div>
  );
}
