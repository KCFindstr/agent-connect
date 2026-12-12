/**
 * Live Guild Activity Timeline feed for the Guild Workbench.
 * Built on shared Guild UI primitives (`GuildPanel`, `GuildBadge`, `GuildButton`, `GuildSelect`)
 * so Modern Studio, Sunlit Fantasy, and Cyberpunk Loft themes inherit automatically.
 */
import type { ActivityWireEntry, ActivityWireKind, ProjectId, ProjectPod, SeatId, SeatInstance } from "@acr/shared-types";
import {
  ArrowUp,
  CheckCircle2,
  ClipboardList,
  Clock,
  Crosshair,
  Gift,
  GitBranch,
  Hammer,
  Hourglass,
  MessagesSquare,
  Play,
  RefreshCw,
  Search,
  ShieldAlert,
  ShieldCheck,
  Sparkles,
} from "lucide-react";
import type { LucideIcon } from "lucide-react";
import type { ReactElement } from "react";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useReducedMotion } from "../../hooks";

import type { TranslationKey } from "../../i18n";
import { useI18n } from "../../i18n";
import { useActivityStore } from "../../stores/activityStore";
import { seatNoticeCode, seatNoticeText } from "../../services/seatNotices";
import { getClient } from "../../stores/guild/support";
import { useGuildStore } from "../../stores/guildStore";
import {
  GuildBadge,
  GuildButton,
  GuildPanel,
  GuildSelect,
  GuildTextField,
  PodShapeGlyph,
  pushToast,
  type GuildSelectOption,
} from "../../ui";
import {
  ACTIVITY_FILTER_KINDS,
  activityFilterLabelKey,
  activityKindLabelKey,
  activityToneOf,
  filterActivityEntries,
  formatRelativeTimestamp,
  searchActivityEntries,
  type ActivityFilterKind,
} from "./activityUtils";
import { useOlderActivity } from "./useOlderActivity";

const RELATIVE_TIME_TICK_MS = 30_000;

/** Category glyphs mirror the card badge icons so each filter chip maps visually onto its cards. */
const FILTER_ICON: Readonly<Record<ActivityFilterKind, LucideIcon | null>> = {
  all: null,
  turns: Play,
  approvals: ShieldAlert,
  subagents: GitBranch,
  workspace: Hammer,
};

/** What the card's Focus CTA names: a seat ("Focus Gemini") or a Project Pod ("Focus Agent Connect"). */
type ActivityJumpTarget = "seat" | "project";

interface ActivityJump {
  label: string;
  target: ActivityJumpTarget;
}

export interface ActivityFeedProps {
  /** True while the feed is on screen: it hydrates, ticks relative times, and pages older entries only then. */
  active: boolean;
  onFocusSeat?: (seatId: SeatId) => void;
  onFocusProject?: (projectId: ProjectId) => void;
}

function renderKindIcon(kind: ActivityWireKind): ReactElement {
  const props = { size: 13, strokeWidth: 2.3, "aria-hidden": true as const };
  switch (kind) {
    case "turn_started":
      return <Play {...props} />;
    case "turn_completed":
      return <CheckCircle2 {...props} />;
    case "agent_wake_started":
      return <MessagesSquare {...props} />;
    case "agent_wake_waiting":
      return <Hourglass {...props} />;
    case "scheduled_wake_started":
      return <Clock {...props} />;
    case "scheduled_wake_skipped":
      return <Hourglass {...props} />;
    case "seat_notice":
    case "approval_requested":
      return <ShieldAlert {...props} />;
    case "approval_resolved":
      return <ShieldCheck {...props} />;
    case "subagent_spawned":
      return <GitBranch {...props} />;
    case "subagent_finished":
      return <Sparkles {...props} />;
    case "whiteboard_updated":
      return <ClipboardList {...props} />;
    case "reward_granted":
      return <Gift {...props} />;
    case "build_edited":
      return <Hammer {...props} />;
  }
}

interface ActivityCardProps {
  entry: ActivityWireEntry;
  seat: SeatInstance | null;
  pod: ProjectPod | null;
  relativeTime: string;
  kindLabel: string;
  jump: ActivityJump | null;
  onJump: (() => void) | null;
}

const WAKE_WAIT_DETAILS: Readonly<Record<string, TranslationKey>> = {
  project_untrusted: "activity.wakeDetail.project_untrusted",
  stopped: "activity.wakeDetail.stopped",
  asleep: "activity.wakeDetail.asleep",
  wakes_off: "activity.wakeDetail.wakes_off",
  busy: "activity.wakeDetail.busy",
  debounce: "activity.wakeDetail.debounce",
  rate: "activity.wakeDetail.rate",
  silent: "activity.wakeDetail.silent",
  retired: "activity.wakeDetail.retired",
  project_orphaned: "activity.wakeDetail.project_orphaned",
};

const SCHEDULED_WAKE_SKIP_DETAILS: Readonly<Record<string, TranslationKey>> = {
  quiet: "activity.scheduledSkipDetail.quiet",
  outside_active_hours: "activity.scheduledSkipDetail.outside_active_hours",
  busy: "activity.scheduledSkipDetail.busy",
  rate: "activity.scheduledSkipDetail.rate",
  cli_not_ready: "activity.scheduledSkipDetail.cli_not_ready",
  cli_limit: "activity.scheduledSkipDetail.cli_limit",
  cli_unavailable: "activity.scheduledSkipDetail.cli_unavailable",
  auth: "activity.scheduledSkipDetail.auth",
  quota: "activity.scheduledSkipDetail.quota",
  asleep: "activity.scheduledSkipDetail.asleep",
  stopped: "activity.scheduledSkipDetail.stopped",
  wakes_off: "activity.scheduledSkipDetail.wakes_off",
  project_untrusted: "activity.scheduledSkipDetail.project_untrusted",
  silent: "activity.scheduledSkipDetail.silent",
  work_focused_excluded: "activity.scheduledSkipDetail.work_focused_excluded",
  retired: "activity.scheduledSkipDetail.retired",
  project_orphaned: "activity.scheduledSkipDetail.project_orphaned",
};

const WAKE_PROMPT_DETAILS: Readonly<Record<string, TranslationKey>> = {
  look_around: "autoWake.prompt.builtin.look_around",
  board_triage: "autoWake.prompt.builtin.board_triage",
  status_note: "autoWake.prompt.builtin.status_note",
  social: "autoWake.prompt.builtin.social",
  custom: "autoWake.prompt.custom",
};

const TURN_OUTCOME_DETAILS: Readonly<Record<string, TranslationKey>> = {
  completed: "activity.turnOutcome.completed",
  interrupted: "activity.turnOutcome.interrupted",
  failed: "activity.turnOutcome.failed",
  rejected: "activity.turnOutcome.rejected",
  indeterminate: "activity.turnOutcome.indeterminate",
};

function formatActivityDetail(
  entry: ActivityWireEntry,
  pod: ProjectPod | null,
  t: (key: TranslationKey) => string,
): string | null {
  const raw = entry.detail?.trim() ?? "";
  if (!raw) return null;
  if (entry.kind === "agent_wake_waiting") {
    if (raw === "project_untrusted" && pod?.trusted) {
      return t("activity.wakeDetail.project_untrusted_resolved");
    }
    const key = WAKE_WAIT_DETAILS[raw];
    if (key) return t(key);
  }
  if (entry.kind === "scheduled_wake_skipped") {
    const key = SCHEDULED_WAKE_SKIP_DETAILS[raw];
    if (key) return t(key);
  }
  if (entry.kind === "scheduled_wake_started") {
    const key = WAKE_PROMPT_DETAILS[raw];
    if (key) return t(key);
  }
  if (entry.kind === "turn_completed") {
    const directOutcome = TURN_OUTCOME_DETAILS[raw.toLowerCase()];
    if (directOutcome) return t(directOutcome);
  }
  return raw;
}

function ActivityCard({
  entry,
  seat,
  pod,
  relativeTime,
  kindLabel,
  jump,
  onJump,
}: ActivityCardProps): ReactElement {
  const { t } = useI18n();
  const notice = entry.kind === "seat_notice" ? seatNoticeCode(entry.title) : null;
  const detailText = notice ? null : formatActivityDetail(entry, pod, t);
  const tone = activityToneOf(entry.kind);
  const cta = onJump && jump ? jump : null;
  // The CTA already names its target, so the metadata strip drops that name instead of truncating it twice.
  const podName = pod && !(cta?.target === "project") ? pod.name : null;
  const seatName = seat && !(cta?.target === "seat") ? seat.displayName : null;
  const metaTitle = [pod?.name, seat?.displayName].filter((part): part is string => Boolean(part)).join(" · ");

  return (
    <li>
      <GuildPanel
        as="article"
        variant="vellum"
        padding="sm"
        flourishes={false}
        innerBorder={false}
        bodyClassName="flex flex-col gap-1.5"
      >
        <div className="flex items-center justify-between gap-2">
          <GuildBadge tone={tone} variant="soft" size="sm" icon={renderKindIcon(entry.kind)}>
            {kindLabel}
          </GuildBadge>
          <time
            dateTime={entry.createdAt}
            title={entry.createdAt}
            className="flex-none text-[11px] font-semibold text-ink-muted tabular-nums"
          >
            {relativeTime}
          </time>
        </div>

        <p className="text-[13px] leading-snug font-bold text-ink">{notice ? seatNoticeText(t, notice) : entry.title}</p>

        {detailText ? (
          <p className="truncate text-[12px] leading-snug text-ink-muted" title={detailText}>
            {detailText}
          </p>
        ) : null}

        {pod || seat || cta ? (
          <div className="mt-0.5 flex items-center gap-2 border-t border-gold/25 pt-2">
            <div className="flex min-w-0 flex-1 items-center gap-1.5" title={metaTitle || undefined}>
              {pod ? <PodShapeGlyph pod={pod} size={16} className="flex-none" /> : null}
              {podName || seatName ? (
                <span className="min-w-0 truncate py-px text-[12px] leading-[1.25]">
                  {podName ? <span className="pcr-pod-name pcr-display">{podName}</span> : null}
                  {podName && seatName ? <span className="text-ink-muted"> · </span> : null}
                  {seatName ? <span className="font-semibold text-ink-soft">{seatName}</span> : null}
                </span>
              ) : null}
            </div>
            {cta && onJump ? (
              <GuildButton
                size="xs"
                variant="ghost"
                leadingIcon={<Crosshair size={12} />}
                onClick={onJump}
                aria-label={cta.label}
                className="max-w-[62%] flex-none"
              >
                <span className="truncate">{cta.label}</span>
              </GuildButton>
            ) : null}
          </div>
        ) : null}
      </GuildPanel>
    </li>
  );
}

/** Re-fetches the timeline from the live daemon scope; a no-op until the transport is installed. */
export function useActivityRefresh(): { refresh: () => void; loading: boolean } {
  const loading = useActivityStore((state) => state.loading);
  const hydrate = useActivityStore((state) => state.hydrate);
  const refresh = useCallback((): void => {
    try {
      const client = getClient();
      const { sessionGen, confirmedEpoch } = useGuildStore.getState();
      const scopeKey = confirmedEpoch !== null ? `${sessionGen}:${confirmedEpoch}` : `${sessionGen}:none`;
      void hydrate(client, { scopeKey });
    } catch {
      // Transport not yet installed; ignore until guild hydration completes.
    }
  }, [hydrate]);
  return { refresh, loading };
}

/** Live Guild Activity feed body: search, filters, timeline cards, and older-entry paging. */
export function ActivityFeed({ active: open, onFocusSeat, onFocusProject }: ActivityFeedProps): ReactElement {
  const { locale, t } = useI18n();

  const entries = useActivityStore((state) => state.entries);
  const hydrated = useActivityStore((state) => state.hydrated);
  const attempted = useActivityStore((state) => state.attempted);
  const error = useActivityStore((state) => state.error);
  const filterKind = useActivityStore((state) => state.filterKind);
  const filterProjectId = useActivityStore((state) => state.filterProjectId);
  const setFilterKind = useActivityStore((state) => state.setFilterKind);
  const setFilterProject = useActivityStore((state) => state.setFilterProject);

  const snapshot = useGuildStore((state) => state.snapshot);
  const hydration = useGuildStore((state) => state.hydration);

  const [nowMs, setNowMs] = useState<number>(() => Date.now());
  const [query, setQuery] = useState("");

  const { refresh: handleRefresh, loading } = useActivityRefresh();

  // Auto-hydrate once on first open when not yet attempted, and keep relative timestamps fresh while visible.
  useEffect(() => {
    if (!open) return;
    setNowMs(Date.now());
    if (!hydrated && !attempted && !loading && hydration === "ready") {
      handleRefresh();
    }
    const timer = window.setInterval(() => {
      setNowMs(Date.now());
    }, RELATIVE_TIME_TICK_MS);
    return () => window.clearInterval(timer);
  }, [open, hydrated, attempted, loading, hydration, handleRefresh]);

  const pods = useMemo(() => snapshot?.projects ?? [], [snapshot]);
  const podsById = useMemo(() => new Map(pods.map((pod) => [pod.id, pod] as const)), [pods]);
  const seatsById = useMemo(
    () => new Map((snapshot?.seats ?? []).map((seat) => [seat.seatId, seat] as const)),
    [snapshot],
  );

  const effectiveProjectId: ProjectId | "all" =
    filterProjectId !== "all" && podsById.has(filterProjectId) ? filterProjectId : "all";

  const namesOf = useCallback(
    (entry: ActivityWireEntry): readonly string[] => [
      (entry.seatId ? seatsById.get(entry.seatId)?.displayName : undefined) ?? "",
      (entry.projectId ? podsById.get(entry.projectId)?.name : undefined) ?? "",
    ],
    [seatsById, podsById],
  );
  const names = useMemo(() => [...seatsById.values()].map(({ displayName }) => displayName).concat(pods.map(({ name }) => name)), [seatsById, pods]);
  const liveEntries = useMemo(
    () => searchActivityEntries(filterActivityEntries(entries, filterKind, effectiveProjectId), query, namesOf),
    [entries, filterKind, effectiveProjectId, query, namesOf],
  );
  const older = useOlderActivity(open, entries, liveEntries, { kind: filterKind, projectId: effectiveProjectId, text: query, namesOf, names });
  const visibleEntries = older.entries;
  const totalCount = entries.length + (visibleEntries.length - liveEntries.length);

  const projectOptions = useMemo<GuildSelectOption<ProjectId | "all">[]>(
    () => [
      { value: "all", label: t("activity.projectFilter.all") },
      ...pods.map((pod) => ({ value: pod.id, label: pod.name })),
    ],
    [pods, t],
  );

  const hasActiveFilter = filterKind !== "all" || effectiveProjectId !== "all" || query.trim() !== "";
  const reducedMotion = useReducedMotion();
  const rootRef = useRef<HTMLDivElement>(null);
  const olderRef = useRef({ available: older.available, loading: older.loading, showOlder: older.showOlder });
  olderRef.current = { available: older.available, loading: older.loading, showOlder: older.showOlder };
  const [isAwayFromTop, setIsAwayFromTop] = useState(false);

  useEffect(() => {
    if (!open) return;
    const node = rootRef.current;
    if (!node) return;
    let scroller: HTMLElement | null = node.parentElement;
    while (scroller) {
      const style = getComputedStyle(scroller);
      if (style.overflowY === "auto" || style.overflowY === "scroll") break;
      scroller = scroller.parentElement;
    }
    if (!scroller) return;
    setIsAwayFromTop(scroller.scrollTop > 160);
    const onScroll = (): void => {
      setIsAwayFromTop(scroller.scrollTop > 160);
      const distanceFromBottom = scroller.scrollHeight - scroller.scrollTop - scroller.clientHeight;
      const canPage =
        scroller.scrollTop > 0 &&
        scroller.scrollHeight > scroller.clientHeight &&
        distanceFromBottom <= 100 &&
        olderRef.current.available &&
        !olderRef.current.loading;
      if (canPage) {
        olderRef.current.showOlder();
      }
    };
    scroller.addEventListener("scroll", onScroll, { passive: true });
    return () => scroller.removeEventListener("scroll", onScroll);
  }, [open]);

  const handleJumpToLatest = useCallback((): void => {
    const node = rootRef.current;
    if (!node) return;
    let scroller: HTMLElement | null = node.parentElement;
    while (scroller) {
      const style = getComputedStyle(scroller);
      if (style.overflowY === "auto" || style.overflowY === "scroll") break;
      scroller = scroller.parentElement;
    }
    scroller?.scrollTo({ top: 0, behavior: reducedMotion ? "auto" : "smooth" });
  }, [reducedMotion]);

  const handleJump = useCallback(
    (entry: ActivityWireEntry): void => {
      const liveSnapshot = useGuildStore.getState().snapshot;
      if (entry.seatId && onFocusSeat) {
        const seatExists = liveSnapshot?.seats.some((s) => s.seatId === entry.seatId) ?? false;
        if (seatExists) {
          onFocusSeat(entry.seatId);
          return;
        }
      }
      if (entry.projectId && onFocusProject) {
        const podExists = liveSnapshot?.projects.some((p) => p.id === entry.projectId) ?? false;
        if (podExists) {
          onFocusProject(entry.projectId);
          return;
        }
      }
      pushToast({
        tone: "warning",
        title: t("activity.title"),
        message: locale === "zh-CN" ? "目标角色或项目小队已不存在。" : "That companion or project pod is no longer active.",
      });
    },
    [onFocusSeat, onFocusProject, locale, t],
  );

  const resolveJump = useCallback(
    (entry: ActivityWireEntry, seat: SeatInstance | null, pod: ProjectPod | null): ActivityJump | null => {
      if (entry.seatId && seat && onFocusSeat) {
        return { label: t("activity.jump.seat", { name: seat.displayName }), target: "seat" };
      }
      if (entry.projectId && pod && onFocusProject) {
        return { label: t("activity.jump.project", { name: pod.name }), target: "project" };
      }
      return null;
    },
    [onFocusSeat, onFocusProject, t],
  );

  return (
    <div ref={rootRef} className="relative flex flex-col gap-3">
      <GuildPanel
        as="section"
        variant="vellum"
        padding="sm"
        flourishes={false}
        innerBorder={false}
        aria-label={t("activity.filter.ariaLabel")}
        bodyClassName="flex flex-col gap-2"
      >
        <div className="flex items-center gap-1.5">
          <GuildTextField
            size="sm"
            type="search"
            aria-label={t("activity.search")}
            placeholder={t("activity.search")}
            leadingIcon={<Search size={14} />}
            value={query}
            maxLength={120}
            onValueChange={setQuery}
            className="min-w-0 flex-1"
          />
          <GuildButton
            size="xs"
            variant="ghost"
            iconOnly
            loading={loading}
            aria-label={t("activity.refresh")}
            title={t("activity.refresh")}
            onClick={handleRefresh}
            className="flex-none"
          >
            <RefreshCw size={14} strokeWidth={2.4} />
          </GuildButton>
        </div>
        <div role="group" aria-label={t("activity.filter.ariaLabel")} className="pcr-filter-chips">
          {ACTIVITY_FILTER_KINDS.map((kind: ActivityFilterKind) => {
            const active = filterKind === kind;
            const KindIcon = FILTER_ICON[kind];
            return (
              <button
                key={kind}
                type="button"
                aria-pressed={active}
                onClick={() => setFilterKind(kind)}
                className="pcr-filter-chip"
              >
                {KindIcon ? <KindIcon size={12} strokeWidth={2.4} aria-hidden="true" /> : null}
                <span className="leading-none">{t(activityFilterLabelKey(kind))}</span>
              </button>
            );
          })}
        </div>

        {pods.length > 1 ? (
          <div className="flex items-center justify-between gap-2">
            <GuildSelect<ProjectId | "all">
              size="sm"
              aria-label={t("activity.projectFilter.ariaLabel")}
              value={effectiveProjectId}
              onChange={setFilterProject}
              options={projectOptions}
              className="min-w-0 flex-1"
            />
            <span className="flex-none text-[11px] font-semibold text-ink-muted tabular-nums">
              {t("activity.count", { shown: visibleEntries.length, total: totalCount })}
            </span>
          </div>
        ) : entries.length > 0 ? (
          <p className="text-end text-[11px] font-semibold text-ink-muted tabular-nums">
            {t("activity.count", { shown: visibleEntries.length, total: totalCount })}
          </p>
        ) : null}
      </GuildPanel>

      {error ? (
        <GuildPanel
          as="section"
          role="alert"
          variant="vellum"
          padding="sm"
          flourishes={false}
          innerBorder={false}
          bodyClassName="flex flex-col items-center gap-2 text-center"
        >
          <p className="text-[12.5px] leading-snug font-semibold text-ink">{error}</p>
          <GuildButton size="xs" variant="rose" loading={loading} onClick={handleRefresh}>
            {t("common.retry")}
          </GuildButton>
        </GuildPanel>
      ) : null}

      {loading && entries.length === 0 ? (
        <GuildPanel variant="vellum" padding="md" flourishes={false} innerBorder={false}>
          <p className="text-center text-[13px] font-semibold text-ink-muted">{t("activity.loading")}</p>
        </GuildPanel>
      ) : visibleEntries.length === 0 && !error ? (
        <GuildPanel
          variant="vellum"
          padding="md"
          flourishes={false}
          innerBorder={false}
          bodyClassName="flex flex-col items-center gap-2 text-center"
        >
          <p className="pcr-display text-[14px] text-ink">{t("activity.empty.title")}</p>
          <p className="text-[12px] leading-relaxed text-ink-muted">
            {hasActiveFilter ? t("activity.empty.filtered") : t("activity.empty.all")}
          </p>
          {hasActiveFilter ? (
            <GuildButton
              size="xs"
              variant="sky"
              onClick={() => {
                setFilterKind("all");
                setFilterProject("all");
                setQuery("");
              }}
            >
              {t("activity.empty.reset")}
            </GuildButton>
          ) : null}
        </GuildPanel>
      ) : (
        <ol aria-label={t("activity.ariaLabel")} className="flex flex-col gap-2">
          {visibleEntries.map((entry) => {
            const seat = entry.seatId ? (seatsById.get(entry.seatId) ?? null) : null;
            const pod = entry.projectId ? (podsById.get(entry.projectId) ?? null) : null;
            const jump = resolveJump(entry, seat, pod);
            return (
              <ActivityCard
                key={entry.id}
                entry={entry}
                seat={seat}
                pod={pod}
                relativeTime={formatRelativeTimestamp(entry.createdAt, locale, nowMs)}
                kindLabel={t(activityKindLabelKey(entry.kind))}
                jump={jump}
                onJump={jump ? () => handleJump(entry) : null}
              />
            );
          })}
        </ol>
      )}
      {older.error ? <p role="alert" className="text-center text-[12.5px] font-semibold text-rose-deep">{older.error}</p> : null}
      {older.available || older.loading ? (
        <GuildButton size="xs" variant="ghost" loading={older.loading} onClick={older.showOlder} className="self-center">
          {t(hasActiveFilter ? "activity.older.filtered" : "activity.older")}
        </GuildButton>
      ) : null}
      {isAwayFromTop ? (
        <div className="pointer-events-none sticky bottom-2.5 z-20 h-0 overflow-visible">
          <button
            type="button"
            onClick={handleJumpToLatest}
            aria-label={t("activity.jumpToLatest")}
            title={t("activity.jumpToLatest")}
            className="pointer-events-auto absolute bottom-0 left-1/2 inline-flex size-8 -translate-x-1/2 cursor-pointer items-center justify-center rounded-full border border-gold/55 bg-parchment-elevated/90 text-oak shadow-sm backdrop-blur-xs transition-colors hover:border-gold hover:bg-vellum hover:text-ink focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-sky/50"
          >
            <ArrowUp size={15} strokeWidth={2.4} aria-hidden="true" />
          </button>
        </div>
      ) : null}
    </div>
  );
}
