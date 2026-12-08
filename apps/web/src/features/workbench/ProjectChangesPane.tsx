/**
 * Project-wide Changes view for the Guild Workbench: shows uncommitted diffs across the project's
 * main checkout plus any isolated agent worktrees, and aggregates per-turn changes across all agents
 * in the project (separate from each agent's own Changes tab).
 */
import type { ProjectId, SeatId, SeatInstance, TurnChangeSet } from "@acr/shared-types";
import { GitBranch, RefreshCw } from "lucide-react";
import type { ReactElement } from "react";
import { useEffect, useId, useMemo, useState } from "react";

import { useI18n } from "../../i18n";
import { findRuntime, seatsInPod, useGuildStore, useUiStore } from "../../stores";
import { getClient } from "../../stores/guild/support";
import { CharacterPortraitFrame, GuildBadge, GuildButton, GuildTabPanel, GuildTabs, PodShapeGlyph, cx } from "../../ui";
import type { GuildTabItem } from "../../ui";
import { FileRow, TurnGroup, useWorkingTree } from "../inspector/ChangesSection";
import { diffReviewKey, projectDiffReviewKey } from "../review/reviewDraftStore";
import { WorkbenchPaneLayout } from "./WorkbenchPaneLayout";

interface ProjectTurnItem {
  seat: SeatInstance;
  turn: TurnChangeSet;
}

function useProjectTurnChanges(seats: readonly SeatInstance[]): { items: readonly ProjectTurnItem[] | null; failed: boolean } {
  const session = useGuildStore((state) => `${state.sessionGen}:${state.confirmedEpoch ?? "-"}`);
  const seatIdsKey = seats.map((seat) => seat.seatId).sort().join(",");
  const key = `${session}:${seatIdsKey}`;
  const [state, setState] = useState<{ key: string; items: readonly ProjectTurnItem[] | null; failed: boolean }>({
    key: "",
    items: null,
    failed: false,
  });

  useEffect(() => {
    if (seats.length === 0) {
      setState({ key, items: [], failed: false });
      return undefined;
    }
    let cancelled = false;
    let timer: ReturnType<typeof setTimeout> | null = null;
    const seatById = new Map(seats.map((seat) => [seat.seatId, seat]));
    const load = (): void => {
      const client = getClient();
      void Promise.allSettled(
        seats.map(async (seat) => {
          const turns = await client.listTurnChanges({ seatId: seat.seatId, limit: 20 });
          return turns.map((turn): ProjectTurnItem => ({ seat, turn }));
        }),
      ).then((results) => {
        if (cancelled) return;
        const collected: ProjectTurnItem[] = [];
        let fulfilled = 0;
        for (const result of results) {
          if (result.status === "fulfilled") {
            fulfilled += 1;
            collected.push(...result.value);
          }
        }
        if (fulfilled === 0) {
          setState((prev) => ({ key, items: prev.key === key ? prev.items : null, failed: true }));
          return;
        }
        collected.sort((a, b) => (b.turn.endedAt ?? b.turn.startedAt).localeCompare(a.turn.endedAt ?? a.turn.startedAt));
        setState({ key, items: collected, failed: false });
      });
    };
    const unsubscribe = getClient().subscribe((event) => {
      if (
        event.kind !== "desktop_resynced" &&
        ((event.kind !== "turn_changes_updated" && event.kind !== "seat_rewound") || !seatById.has(event.seatId))
      ) {
        return;
      }
      if (timer) clearTimeout(timer);
      timer = setTimeout(load, 300);
    });
    load();
    return () => {
      cancelled = true;
      if (timer) clearTimeout(timer);
      unsubscribe();
    };
  }, [key, seats]);

  return state.key === key ? { items: state.items, failed: state.failed } : { items: null, failed: false };
}

function WorkingTreeCard({
  projectId,
  seat,
  label,
  active,
}: {
  projectId: ProjectId;
  seat?: SeatInstance;
  label: string;
  active: boolean;
}): ReactElement {
  const { t } = useI18n();
  const { tree, loading, revision, refresh } = useWorkingTree(projectId, seat?.seatId, active);
  const calls = getClient();

  return (
    <section className="flex flex-col gap-1.5 rounded-2xl border-2 border-gold/55 bg-vellum/40 p-2.5">
      <div className="flex min-w-0 items-center gap-2 text-[12px] text-ink-soft">
        {seat ? (
          <CharacterPortraitFrame
            family={seat.canonicalModelFamily}
            name={seat.displayName}
            seatRole={seat.seatRole}
            size={20}
            showCrown={false}
            framed={false}
            className="flex-none"
          />
        ) : (
          <GitBranch size={15} strokeWidth={2.3} aria-hidden="true" className="flex-none text-oak" />
        )}
        <span className="pcr-display min-w-0 truncate text-[12.5px] text-ink">{label}</span>
        {tree?.branch ? (
          <GuildBadge size="sm" tone="neutral" variant="outline" className="max-w-[10rem]">
            <code className="min-w-0 truncate font-mono text-[11px]">{tree.branch}</code>
          </GuildBadge>
        ) : null}
        {tree ? (
          <span className="flex-none text-[11.5px] text-ink-muted">
            {t(tree.files.length === 1 ? "changes.files.one" : "changes.files", { count: tree.files.length })}
          </span>
        ) : null}
        <GuildButton
          size="xs"
          variant="ghost"
          iconOnly
          aria-label={t("changes.refresh")}
          title={t("changes.refresh")}
          disabled={loading}
          onClick={refresh}
          className="ms-auto"
        >
          <RefreshCw className={cx(loading && "animate-spin")} />
        </GuildButton>
      </div>
      {tree === null ? (
        <p className="py-4 text-center text-[12.5px] text-ink-muted">{loading ? t("common.loading") : t("changes.failed")}</p>
      ) : !tree.git ? (
        <p className="py-4 text-center text-[12.5px] text-ink-muted">{t("changes.noGit")}</p>
      ) : tree.files.length === 0 ? (
        <p className="py-4 text-center text-[12.5px] text-ink-muted">{t("changes.clean")}</p>
      ) : (
        <ul className="flex flex-col rounded-xl border-2 border-gold/60 bg-parchment-elevated px-1 py-1 shadow-xs">
          {tree.files.map((file) => (
            <FileRow
              key={file.path}
              path={file.path}
              oldPath={file.oldPath}
              kind={file.status}
              additions={file.additions}
              deletions={file.deletions}
              binary={file.binary}
              refreshKey={revision}
              load={() =>
                calls.getWorkingTreeFileDiff(
                  seat ? { projectId, seatId: seat.seatId, path: file.path } : { projectId, path: file.path },
                )
              }
              reviewKey={seat ? diffReviewKey(seat.seatId, "uncommitted", file.path) : projectDiffReviewKey(projectId, file.path)}
              projectId={projectId}
            />
          ))}
        </ul>
      )}
      {tree?.truncated ? <p className="text-[11.5px] text-ink-muted">{t("changes.listTruncated")}</p> : null}
    </section>
  );
}

function ProjectByTurn({ seats }: { seats: readonly SeatInstance[] }): ReactElement {
  const { t } = useI18n();
  const chatByThread = useGuildStore((state) => state.chatByThread);
  const { items, failed } = useProjectTurnChanges(seats);
  const [filterSeatId, setFilterSeatId] = useState<SeatId | "all">("all");

  const activeFilter = filterSeatId === "all" || seats.some((seat) => seat.seatId === filterSeatId) ? filterSeatId : "all";

  const promptsBySeat = useMemo(() => {
    const outer = new Map<SeatId, Map<string, string>>();
    for (const seat of seats) {
      const entries = chatByThread[seat.seatId] ?? [];
      const map = new Map<string, string>();
      for (const entry of entries) {
        const turnId = entry.turnId;
        if (turnId && entry.kind === "message" && entry.author === "human" && !map.has(turnId)) {
          map.set(turnId, entry.text);
        }
      }
      outer.set(seat.seatId, map);
    }
    return outer;
  }, [seats, chatByThread]);

  if (seats.length === 0) {
    return <p className="py-8 text-center text-[12.5px] text-ink-muted">{t("changes.project.noAgents")}</p>;
  }
  if (items === null) {
    return <p className="py-8 text-center text-[12.5px] text-ink-muted">{failed ? t("changes.failed") : t("common.loading")}</p>;
  }

  const withFiles = items.filter(
    (item) => item.turn.files.length > 0 && (activeFilter === "all" || item.seat.seatId === activeFilter),
  );

  return (
    <div className="flex flex-col gap-2.5">
      {seats.length > 1 ? (
        <div role="group" aria-label={t("changes.project.filterAgents")} className="flex flex-wrap items-center gap-1">
          <button
            type="button"
            aria-pressed={activeFilter === "all"}
            onClick={() => setFilterSeatId("all")}
            className={cx(
              "inline-flex items-center gap-1 rounded-full border px-2.5 py-0.5 text-[11.5px] font-bold transition-colors",
              activeFilter === "all"
                ? "border-gold-deep bg-parchment-elevated text-ink shadow-xs"
                : "border-gold/50 bg-vellum/50 text-ink-soft hover:bg-vellum hover:text-ink",
            )}
          >
            {t("changes.project.allAgents")}
          </button>
          {seats.map((seat) => {
            const selected = activeFilter === seat.seatId;
            return (
              <button
                key={seat.seatId}
                type="button"
                aria-pressed={selected}
                onClick={() => setFilterSeatId(seat.seatId)}
                className={cx(
                  "inline-flex items-center gap-1 rounded-full border px-2 py-0.5 text-[11.5px] font-bold transition-colors",
                  selected
                    ? "border-gold-deep bg-parchment-elevated text-ink shadow-xs"
                    : "border-gold/50 bg-vellum/50 text-ink-soft hover:bg-vellum hover:text-ink",
                )}
              >
                <CharacterPortraitFrame
                  family={seat.canonicalModelFamily}
                  name={seat.displayName}
                  seatRole={seat.seatRole}
                  size={15}
                  showCrown={false}
                  framed={false}
                  className="flex-none"
                />
                <span className="max-w-[8rem] truncate">{seat.displayName}</span>
              </button>
            );
          })}
        </div>
      ) : null}
      {withFiles.length === 0 ? (
        <p className="py-6 text-center text-[12.5px] text-ink-muted">{t("changes.none")}</p>
      ) : (
        <div className="flex flex-col gap-2">
          {withFiles.map(({ seat, turn }, index) => (
            <TurnGroup
              key={`${seat.seatId}:${turn.turnId}`}
              seat={seat}
              turn={turn}
              prompt={promptsBySeat.get(seat.seatId)?.get(turn.turnId) ?? null}
              defaultOpen={index === 0}
              showAuthor
            />
          ))}
        </div>
      )}
    </div>
  );
}

type ProjectChangesTab = "tree" | "turns";

export function ProjectChangesPane({ projectId }: { projectId: ProjectId }): ReactElement {
  const { t } = useI18n();
  const idBase = useId();
  const [view, setView] = useState<ProjectChangesTab>("tree");
  const snapshot = useGuildStore((state) => state.snapshot);
  const reviewing = useGuildStore((state) => state.capabilities.diffReview);

  const pods = useMemo(() => (snapshot?.projects ?? []).filter((candidate) => candidate.orphanedAt === null), [snapshot]);
  const pod = pods.find((candidate) => candidate.id === projectId) ?? null;
  const seats = useMemo(() => (pod ? seatsInPod(snapshot, pod.id) : []), [snapshot, pod]);
  const worktreeSeats = useMemo(
    () => seats.filter((seat) => findRuntime(snapshot, seat.seatId)?.workspace?.kind === "worktree"),
    [seats, snapshot],
  );
  const podItems: GuildTabItem<string>[] = useMemo(
    () => pods.map((candidate) => ({ id: candidate.id, label: <PodShapeGlyph pod={candidate} size={16} showName /> })),
    [pods],
  );

  if (!pod) {
    return <p className="p-4 text-center text-[13px] text-ink-muted">{t("campus.noPods")}</p>;
  }

  return (
    <WorkbenchPaneLayout
      header={
        <>
          <PodShapeGlyph pod={pod} size={22} />
          <span className="pcr-display min-w-0 truncate text-[13.5px] text-ink">{t("workbench.rail.changes")}</span>
          <span className="min-w-0 truncate text-[12px] font-bold text-ink-muted">{pod.name}</span>
        </>
      }
      bodyClassName="flex flex-col gap-3"
    >
      {pods.length > 1 ? (
        <GuildTabs
          items={podItems}
          value={pod.id}
          onChange={(next) => {
            const target = pods.find((candidate) => candidate.id === next);
            useUiStore.getState().openWorkbenchTab(
              { kind: "project_changes", projectId: next, title: target?.name ?? next },
              { preview: false },
            );
          }}
          aria-label={t("whiteboard.pods")}
          className="pcr-no-scrollbar max-w-full flex-none overflow-x-auto"
        />
      ) : null}
      {!reviewing ? (
        <p className="py-10 text-center text-[13px] text-ink-muted">{t("changes.project.unavailable")}</p>
      ) : (
        <section className="flex flex-col gap-2.5" aria-label={t("workbench.rail.changes")}>
          <GuildTabs
            idBase={idBase}
            items={[
              { id: "tree", label: t("changes.view.tree") },
              { id: "turns", label: t("changes.view.turns") },
            ]}
            value={view}
            onChange={setView}
            dense
            className="flex-none self-start"
            aria-label={t("workbench.rail.changes")}
          />
          <GuildTabPanel idBase={idBase} tabId="tree" active={view === "tree"}>
            {view === "tree" ? (
              <div className="flex flex-col gap-3">
                <WorkingTreeCard projectId={pod.id} label={t("changes.project.mainCheckout")} active />
                {worktreeSeats.map((seat) => (
                  <WorkingTreeCard
                    key={seat.seatId}
                    projectId={pod.id}
                    seat={seat}
                    label={t("changes.project.worktree", { name: seat.displayName })}
                    active
                  />
                ))}
              </div>
            ) : null}
          </GuildTabPanel>
          <GuildTabPanel idBase={idBase} tabId="turns" active={view === "turns"}>
            {view === "turns" ? <ProjectByTurn seats={seats} /> : null}
          </GuildTabPanel>
        </section>
      )}
    </WorkbenchPaneLayout>
  );
}
