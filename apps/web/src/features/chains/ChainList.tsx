/** Who is answering whom: turns so far, who runs, what waits and why, and how to stop it. */
import type { CausalChain, ChainQueueEntry, ProjectId, SeatId, SeatInstance } from "@acr/shared-types";
import { OctagonX, RefreshCw, Square } from "lucide-react";
import type { ReactElement } from "react";
import { useState } from "react";

import { useI18n } from "../../i18n";
import { findPod, findSeat, useGuildStore } from "../../stores";
import { getClient, reportError } from "../../stores/guild/support";
import type { ToneName } from "../../ui";
import { CharacterPortraitFrame, GuildBadge, GuildButton, pushToast } from "../../ui";
import { useFormatters } from "../shared/format";
import { isActive, startsWhen } from "./chainMath";
import { useChains } from "./useChains";

const STATE_TONE: Readonly<Record<CausalChain["state"], ToneName>> = { running: "mint", waiting: "sky", finished: "neutral", stopped: "rose" };
const SHOWN_SEATS = 6;

function useSeatLookup(): (seatId: SeatId) => SeatInstance | null {
  const snapshot = useGuildStore((state) => state.snapshot);
  return (seatId) => findSeat(snapshot, seatId);
}

function QueueLine({ entry, name }: { entry: ChainQueueEntry; name: string }): ReactElement {
  const { t, locale } = useI18n();
  const when = startsWhen(entry.nextStartAt, Date.now());
  const time =
    when === "at" && entry.nextStartAt !== null
      ? new Intl.DateTimeFormat(locale, { weekday: "short", hour: "numeric", minute: "2-digit" }).format(new Date(entry.nextStartAt))
      : null;
  return (
    <li className="text-[12px] leading-snug text-ink-soft">
      {t(entry.items === 1 ? "chains.queue.one" : "chains.queue.many", { name, count: entry.items, reason: t(`chains.wait.${entry.reason}`) })}
      {when === "unknown" ? null : <span className="text-ink-muted"> {time === null ? t("chains.starts.soon") : t("chains.starts.at", { time })}</span>}
    </li>
  );
}

function ChainRow({ chain, showProject, onStopped }: { chain: CausalChain; showProject: boolean; onStopped: (chain: CausalChain) => void }): ReactElement {
  const { t, locale } = useI18n();
  const { relative } = useFormatters();
  const seatOf = useSeatLookup();
  const project = useGuildStore((state) => findPod(state.snapshot, chain.projectId)?.name ?? null);
  const [busy, setBusy] = useState(false);
  const nameOf = (seatId: SeatId): string => seatOf(seatId)?.displayName ?? t("chains.seatGone");
  const { kind, seatId, deviceLabel } = chain.startedBy;
  const starter =
    kind === "human"
      ? deviceLabel === null
        ? t("chains.startedBy.you")
        : t("chains.startedBy.device", { device: deviceLabel })
      : kind === "agent" && seatId !== null
        ? t("chains.startedBy.agent", { name: nameOf(seatId) })
        : t("chains.startedBy.app");
  const hidden = chain.seatIds.length - SHOWN_SEATS;

  const stop = async (): Promise<void> => {
    setBusy(true);
    try {
      onStopped(await getClient().stopCausalChain(chain.rootId));
    } catch (error) {
      reportError(error);
    } finally {
      setBusy(false);
    }
  };

  return (
    <li className="flex min-w-0 flex-col gap-1.5 rounded-xl border-2 border-gold/40 bg-parchment-elevated px-2.5 py-2">
      <div className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1.5">
        <ul className="flex flex-none items-center gap-1" aria-label={t("chains.seats")}>
          {chain.seatIds.slice(0, SHOWN_SEATS).map((id) => {
            const seat = seatOf(id);
            const name = nameOf(id);
            return (
              <li key={id} title={chain.runningSeatIds.includes(id) ? t("chains.seatRunning", { name }) : name} className={chain.runningSeatIds.includes(id) ? "rounded-full ring-2 ring-mint" : undefined}>
                <CharacterPortraitFrame family={seat?.canonicalModelFamily ?? ""} name={name} seatRole="worker" size={28} />
              </li>
            );
          })}
          {hidden > 0 ? <li className="text-[11.5px] font-bold text-ink-muted">+{hidden}</li> : null}
        </ul>
        <GuildBadge size="sm" tone={STATE_TONE[chain.state]}>{t(`chains.state.${chain.state}`)}</GuildBadge>
        <span className="pcr-tabular text-[12.5px] font-bold text-ink">
          {t(chain.turns === 1 ? "chains.turns.one" : "chains.turns.many", { count: new Intl.NumberFormat(locale).format(chain.turns) })}
        </span>
        {isActive(chain) ? (
          <GuildButton size="xs" variant="ghost" className="ms-auto" loading={busy} leadingIcon={<Square />} onClick={() => void stop()}>
            {t("chains.stop")}
          </GuildButton>
        ) : null}
      </div>
      {chain.preview === null ? null : <p className="line-clamp-2 min-w-0 text-[12.5px] leading-snug text-ink [overflow-wrap:anywhere]">{chain.preview}</p>}
      <p className="text-[11.5px] leading-snug text-ink-muted">
        {[showProject ? project : null, starter, relative(chain.lastTurnAt ?? chain.startedAt)].filter((part) => part !== null).join(" · ")}
      </p>
      {chain.queue.length > 0 ? (
        <ul className="flex min-w-0 flex-col gap-0.5 border-t border-dashed border-gold/50 pt-1.5">
          {chain.queue.map((entry) => (
            <QueueLine key={entry.seatId} entry={entry} name={nameOf(entry.seatId)} />
          ))}
        </ul>
      ) : null}
    </li>
  );
}

/** `projectId` null lists every project. */
export function ChainList({ projectId }: { projectId: ProjectId | null }): ReactElement | null {
  const { t } = useI18n();
  const [finishedToo, setFinishedToo] = useState(false);
  const { chains, supported, loading, error, hasMore, loadMore, reload, put } = useChains(projectId, !finishedToo);
  const [busy, setBusy] = useState(false);
  if (!supported) return null;
  const active = chains.filter(isActive).length;

  const stopAll = async (): Promise<void> => {
    setBusy(true);
    try {
      const { stopped } = await getClient().stopAllCausalChains(projectId);
      pushToast({ tone: "success", title: t(stopped === 1 ? "chains.stopped.one" : "chains.stopped.many", { count: stopped }) });
      reload();
    } catch (caught) {
      reportError(caught);
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="flex min-w-0 flex-col gap-2">
      <div className="flex min-w-0 flex-wrap items-center gap-2">
        <h4 className="min-w-0 flex-1 text-[12.5px] font-bold text-ink">{t(finishedToo ? "chains.title.all" : "chains.title.active")}</h4>
        <GuildButton size="xs" variant="ghost" aria-pressed={finishedToo} onClick={() => setFinishedToo((value) => !value)}>
          {t(finishedToo ? "chains.show.active" : "chains.show.all")}
        </GuildButton>
        <GuildButton size="xs" variant="ghost" iconOnly aria-label={t("common.refresh")} title={t("common.refresh")} onClick={reload}>
          <RefreshCw />
        </GuildButton>
        {active > 1 ? (
          <GuildButton size="xs" variant="rose" loading={busy} leadingIcon={<OctagonX />} onClick={() => void stopAll()}>
            {t("chains.stopAll")}
          </GuildButton>
        ) : null}
      </div>
      {error !== null ? <p role="alert" className="text-[12.5px] text-rose-deep">{error}</p> : null}
      {chains.length > 0 ? (
        <ul className="flex min-w-0 flex-col gap-2">
          {chains.map((chain) => (
            <ChainRow key={chain.rootId} chain={chain} showProject={projectId === null} onStopped={put} />
          ))}
        </ul>
      ) : loading || error !== null ? null : (
        <p className="text-[12.5px] text-ink-muted">{t(finishedToo ? "chains.empty.all" : "chains.empty.active")}</p>
      )}
      {hasMore ? (
        <GuildButton size="xs" variant="ghost" loading={loading} className="self-start" onClick={loadMore}>
          {t("chains.more")}
        </GuildButton>
      ) : null}
    </div>
  );
}
