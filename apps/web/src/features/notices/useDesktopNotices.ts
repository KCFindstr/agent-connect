/** Desktop notifications while the window is in the background, and the sound for work that finished. */
import type { OperationRecord, SeatId, TurnRow } from "@acr/shared-types";
import { useEffect } from "react";

import { translateCurrent, useLocaleStore } from "../../i18n";
import { findPod, findSeat, launchRejectionText, playSound, useGuildStore } from "../../stores";
import { getClient } from "../../stores/guild/support";
import type { NoticeKind } from "../../stores/noticeChoices";
import { isNoticeOn } from "../../stores/noticeChoices";
import { longChain } from "../shared/chainsWire";
import { formatDuration } from "../shared/format";
import type { NoticeEvent } from "./noticeDiff";
import { noticeFromEvent, noticesBetween, rememberNotice, startedByUser, whiteboardMentionNotices } from "./noticeDiff";

import { mentionNoticeTitle } from "./mentionNoticeTitle";

const RECENT_TURNS = 10;

const currentLocale = () => useLocaleStore.getState().locale;

function show(kind: NoticeKind, title: string, body: string): void {
  if (!isNoticeOn(kind) || !useGuildStore.getState().capabilities.desktopNotifications) return;
  void getClient()
    .showDesktopNotification({ kind, title, body })
    .catch(() => undefined);
}

/** How a turn ended, from the turn history where there is one. */
async function readEnd(seatId: SeatId, operation: OperationRecord): Promise<Pick<TurnRow, "state" | "durationMs"> | null> {
  if (operation.terminalAt !== null) return { state: operation.state, durationMs: null };
  if (useGuildStore.getState().capabilities.turnHistory) {
    try {
      const page = await getClient().listTurns({ seatId, limit: RECENT_TURNS });
      const row = page.items.find(({ opId }) => opId === operation.opId);
      if (row && row.terminalAt !== null) return row;
    } catch {
      return null;
    }
  }
  return operation.state === "cancelling" ? { state: "interrupted", durationMs: null } : null;
}

async function reportTurn(seatId: SeatId, operation: OperationRecord): Promise<void> {
  const { snapshot, transportMode } = useGuildStore.getState();
  const seat = findSeat(snapshot, seatId);
  const end = await readEnd(seatId, operation);
  const state = end?.state;
  if (!seat || (state !== "completed" && state !== "failed" && state !== "indeterminate")) return;
  const finished = state === "completed";
  if (finished && !startedByUser(operation)) return;
  // The sandbox plays its own sound.
  if (finished && transportMode !== "demo") playSound("complete");
  const project = findPod(snapshot, seat.projectId)?.name ?? "";
  const took = end?.durationMs == null ? "" : formatDuration(currentLocale(), end.durationMs);
  const kind = finished ? "turn_finished" : "turn_failed";
  show(kind, translateCurrent(`notices.${kind}`, { agent: seat.displayName }), [project, took].filter((part) => part !== "").join(" · "));
}

function report(event: NoticeEvent): void {
  if (event.kind === "turn_ended") {
    void reportTurn(event.seatId, event.operation);
    return;
  }
  if (event.kind === "cli_limit") {
    const cli = translateCurrent(`settings.harness.name.${event.harness}`);
    const time = event.resetAt === null ? null : new Intl.DateTimeFormat(currentLocale(), { weekday: "short", hour: "numeric", minute: "2-digit" }).format(new Date(event.resetAt));
    show("cli_limit", translateCurrent("notices.cli_limit", { cli }), time === null ? translateCurrent("notices.cli_limit.unknown") : translateCurrent("notices.cli_limit.reset", { time }));
    return;
  }
  if (event.kind === "mention") {
    show("mention", mentionNoticeTitle(event, currentLocale()), event.text);
    return;
  }
  const seat = findSeat(useGuildStore.getState().snapshot, event.seatId);
  if (event.kind === "turn_failed") {
    if (seat) show("turn_failed", translateCurrent("notices.turn_failed", { agent: seat.displayName }), launchRejectionText(event.rejection, seat.displayName));
    return;
  }
  if (seat) show(event.kind, translateCurrent(`notices.${event.kind}`, { agent: seat.displayName }), event.text);
}

export function useDesktopNotices(): void {
  const connection = useGuildStore((state) => (state.hydration === "ready" && (state.capabilities.agentChains || state.capabilities.desktopNotifications) ? state.sessionGen : null));
  useEffect(() => {
    if (connection === null) return undefined;
    const seen = new Set<string>();
    return getClient().subscribe((event) => {
      const { snapshot } = useGuildStore.getState();
      if (snapshot !== null) {
        const notice = noticeFromEvent(event, snapshot);
        if (notice?.kind === "turn_failed" || (notice?.kind === "mention" && rememberNotice(seen, snapshot.daemonEpoch + ":" + notice.key))) report(notice);
      }
      const chain = longChain(event);
      const project = chain === null ? null : findPod(useGuildStore.getState().snapshot, chain.projectId);
      if (chain !== null && project !== null) show("long_chain", translateCurrent("chains.long", { project: project.name, count: chain.turns }), translateCurrent("chains.long.body"));
    });
  }, [connection]);
  useEffect(() => {
    const seen = new Set<string>();
    return useGuildStore.subscribe((state, previous) => {
      if (state.hydration !== "ready" || previous.hydration !== "ready") return;
      const snapshot = state.snapshot;
      if (!snapshot || snapshot.daemonEpoch !== previous.snapshot?.daemonEpoch || state.sessionGen !== previous.sessionGen) {
        seen.clear();
        return;
      }
      for (const event of noticesBetween(previous.snapshot, snapshot)) {
        if (rememberNotice(seen, event.key)) report(event);
      }
      if (state.whiteboardsByProject !== previous.whiteboardsByProject && state.capabilities.desktopNotifications) {
        for (const board of Object.values(state.whiteboardsByProject)) {
          for (const notice of whiteboardMentionNotices(previous.whiteboardsByProject[board.projectId], board, snapshot)) {
            if (rememberNotice(seen, notice.key)) report(notice);
          }
        }
      }
    });
  }, []);
}
