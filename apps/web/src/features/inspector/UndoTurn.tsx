/** Undo from one of your prompts: the CLI takes the conversation and/or files back to before it. */
import type { RewindPoint, RewindSupport, SeatId, SeatInstance } from "@acr/shared-types";
import { FileDiff, TriangleAlert, Undo2 } from "lucide-react";
import type { ReactElement } from "react";
import { useEffect, useState } from "react";

import { useI18n } from "../../i18n";
import { toDaemonClientError } from "../../services";
import { useGuildStore, useOpenClis, useRuntime, useUiStore } from "../../stores";
import { getClient } from "../../stores/guild/support";
import { GuildButton, GuildModal, GuildToggle, GuildTooltip, pushToast } from "../../ui";
import { MESSAGE_ACTION_BTN_CLASS, MESSAGE_ACTION_BTN_DISABLED_CLASS } from "../shared/ChatEntryCard";
import { ReleaseCliNote } from "../shared/ReleaseCliNote";
import { draftKey, restoreDraftText } from "./composer/drafts";
import type { ChangedSince } from "./undoModel";
import { CHANGES_LIMIT, changedSince, conversationOnly } from "./undoModel";

function canLoadRewindPoints(support: RewindSupport | null): boolean {
  return support !== null && (support.conversation || support.files);
}

export function readRewindPoints(support: RewindSupport | null, load: () => Promise<RewindPoint[]>): Promise<RewindPoint[]> | null {
  return canLoadRewindPoints(support) ? load() : null;
}

const NO_POINTS: ReadonlyMap<string, RewindPoint> = new Map();

/** Turns this agent can be taken back to, by turn id. */
export function useRewindPoints(seatId: SeatId | null): { support: RewindSupport | null; points: ReadonlyMap<string, RewindPoint> } {
  const allowed = useGuildStore((state) => state.capabilities.seatRewind);
  const runtime = useRuntime(seatId);
  const support = allowed ? (runtime?.rewind ?? null) : null;
  const session = useGuildStore((state) => `${state.sessionGen}:${state.confirmedEpoch ?? "-"}`);
  const [state, setState] = useState<{ key: string; points: ReadonlyMap<string, RewindPoint> }>({ key: "", points: NO_POINTS });
  const enabled = seatId !== null && canLoadRewindPoints(support);
  // A turn that starts or ends changes what can be undone.
  const key = `${session}:${seatId ?? ""}:${runtime?.activeOperation?.opId ?? ""}`;
  useEffect(() => {
    if (!enabled || seatId === null) return undefined;
    let cancelled = false;
    const load = (): void => {
      void readRewindPoints(support, () => getClient().listRewindPoints(seatId))
        ?.then((points) => {
          if (!cancelled) setState({ key, points: new Map(points.map((point) => [point.turnId, point])) });
        })
        .catch(() => undefined);
    };
    const unsubscribe = getClient().subscribe((event) => {
      if (event.kind === "desktop_resynced" ||
        ((event.kind === "seat_rewound" || event.kind === "turn_changes_updated") && event.seatId === seatId)) load();
    });
    load();
    return () => {
      cancelled = true;
      unsubscribe();
    };
  }, [enabled, seatId, key, support?.conversation, support?.files]);
  return { support, points: enabled && state.key === key ? state.points : NO_POINTS };
}

/** Files changed from this prompt on, loaded once when the dialog opens; null until known or when review is off. */
function useChangedSince(seatId: SeatId, point: RewindPoint, enabled: boolean): ChangedSince | null {
  const [state, setState] = useState<ChangedSince | null>(null);
  const { turnId, startedAt } = point;
  useEffect(() => {
    if (!enabled) return undefined;
    let cancelled = false;
    void getClient()
      .listTurnChanges({ seatId, limit: CHANGES_LIMIT })
      .then((turns) => {
        if (!cancelled) setState(changedSince(turns, { turnId, startedAt }, CHANGES_LIMIT));
      })
      .catch(() => undefined);
    return () => {
      cancelled = true;
    };
  }, [enabled, seatId, turnId, startedAt]);
  return enabled ? state : null;
}

/** The warning a conversation-only undo shows: the CLI leaves the files, and how many changed since this prompt. */
export function FilesStayNote({ cli, changed, onReview }: { cli: string; changed: ChangedSince | null; onReview: ((turnId: string | null) => void) | null }): ReactElement {
  const { t } = useI18n();
  const count = changed?.count;
  const detail =
    changed === null || count === 0
      ? null
      : count === null || count === undefined
        ? t("undo.changedSince.many")
        : t(count === 1 ? "undo.changedSince.one" : "undo.changedSince", { count });
  return (
    <div role="note" className="flex items-start gap-2 rounded-2xl border-2 border-amber/70 bg-amber/12 px-3 py-2">
      <TriangleAlert size={16} aria-hidden="true" className="mt-0.5 flex-none text-amber-deep" />
      <div className="flex min-w-0 flex-1 flex-col items-start gap-1">
        <p className="text-[12.5px] font-bold leading-snug text-ink">{t("undo.conversationOnly", { cli })}</p>
        {detail !== null ? <p className="text-[12px] leading-snug text-ink-soft">{detail}</p> : null}
        {detail !== null && onReview ? (
          <GuildButton size="xs" variant="ghost" leadingIcon={<FileDiff />} onClick={() => onReview(changed?.focusTurnId ?? null)}>
            {t("undo.reviewChanges")}
          </GuildButton>
        ) : null}
      </div>
    </div>
  );
}

function UndoDialog({ seat, point, support, onClose }: { seat: SeatInstance; point: RewindPoint; support: RewindSupport; onClose: () => void }): ReactElement {
  const { t } = useI18n();
  const canConversation = support.conversation && point.conversation;
  const canFiles = support.files && point.files;
  // A CLI that only takes back both at once gets no switches, just a plain statement.
  const together = support.together === true && canConversation && canFiles;
  // A CLI that can only take back the conversation: nothing to choose, and a warning about the files it leaves.
  const onlyConversation = conversationOnly(support, point);
  const reviewing = useGuildStore((state) => state.capabilities.diffReview);
  const changed = useChangedSince(seat.seatId, point, onlyConversation && reviewing);
  const openInspector = useUiStore((state) => state.openInspector);
  const [conversation, setConversation] = useState(canConversation);
  const [files, setFiles] = useState(canFiles);
  const [busy, setBusy] = useState(false);
  const epoch = useGuildStore((state) => state.confirmedEpoch);
  const clis = useOpenClis([seat.seatId]);
  const releaseIdleClis = useGuildStore((state) => state.releaseIdleClis);
  const review = (turnId: string | null): void => {
    onClose();
    openInspector(seat.seatId, { tab: "artifacts", turnId });
  };
  const undo = async (): Promise<void> => {
    if (epoch === null) return;
    setBusy(true);
    try {
      // A CLI that is open holds the conversation in memory, so it has to go first.
      if (!(await releaseIdleClis([seat.seatId]))) return;
      const result = await getClient().rewindSeat({ seatId: seat.seatId, turnId: point.turnId, conversation, files, expectedDaemonEpoch: epoch });
      if (result.outcome === "rewound" || result.outcome === "partial") {
        if (conversation) {
          useGuildStore.getState().applyClientEvent({
            kind: "seat_rewound",
            daemonEpoch: epoch,
            seatId: seat.seatId,
            turnId: point.turnId,
            conversation: true,
            files: files && result.filesRestored !== null,
          });
          if (result.restoredPrompt) {
            restoreDraftText(draftKey("panel", { kind: "seat", seatId: seat.seatId }), result.restoredPrompt);
          }
        }
        pushToast({
          tone: result.outcome === "rewound" ? "success" : "warning",
          title: t(onlyConversation ? "undo.done.conversation" : "undo.done"),
          message:
            result.outcome === "partial"
              ? t(result.skipped.length === 1 ? "undo.partial.one" : "undo.partial", { count: result.skipped.length })
              : onlyConversation
                ? t("undo.done.conversation.hint")
                : undefined,
        });
        onClose();
      } else {
        pushToast({ tone: "warning", title: t(`undo.outcome.${result.outcome}`) });
      }
    } catch (error) {
      pushToast({ tone: "warning", title: t("undo.failed"), message: toDaemonClientError(error).message });
    } finally {
      setBusy(false);
    }
  };
  return (
    <GuildModal
      open
      onClose={onClose}
      size="sm"
      tone="rose"
      title={t(onlyConversation ? "undo.title.conversation" : "undo.title")}
      footer={
        <>
          <GuildButton variant="ghost" onClick={onClose}>
            {t("common.cancel")}
          </GuildButton>
          <GuildButton variant="rose" leadingIcon={<Undo2 />} disabled={busy || clis.busy.length > 0 || (!conversation && !files)} onClick={() => void undo()}>
            {t("undo.confirm")}
          </GuildButton>
        </>
      }
    >
      <div className="flex flex-col gap-3">
        <blockquote className="line-clamp-3 rounded-xl border-s-4 border-sky/60 bg-sky/10 px-2.5 py-1.5 text-[12.5px] text-ink">{point.prompt}</blockquote>
        {together ? <p className="text-[12.5px] text-ink-soft">{t("undo.together")}</p> : null}
        {onlyConversation ? <p className="text-[12.5px] text-ink-soft">{t("undo.conversation.hint")}</p> : null}
        {canConversation && !together && !onlyConversation ? <GuildToggle checked={conversation} onChange={setConversation} label={t("undo.conversation")} description={t("undo.conversation.hint")} /> : null}
        {canFiles && !together ? <GuildToggle checked={files} onChange={setFiles} label={t("undo.files")} description={t("undo.files.hint")} /> : null}
        {onlyConversation ? <FilesStayNote cli={t(`settings.harness.name.${seat.harness}`)} changed={changed} onReview={reviewing ? review : null} /> : null}
        <ReleaseCliNote {...clis} />
      </div>
    </GuildModal>
  );
}

/** Small action beside one of your prompts in the agent's chat. */
export function UndoTurnButton({ seat, point, support }: { seat: SeatInstance; point: RewindPoint | undefined; support: RewindSupport | null }): ReactElement | null {
  const { t } = useI18n();
  const [open, setOpen] = useState(false);
  if (support === null) return null;
  if (!canLoadRewindPoints(support)) {
    const tip = t("undo.unavailable", { cli: t(`settings.harness.name.${seat.harness}`) });
    return (
      <GuildTooltip content={tip}>
        <button
          type="button"
          aria-label={t("undo.action")}
          aria-disabled="true"
          aria-description={tip}
          className={MESSAGE_ACTION_BTN_DISABLED_CLASS}
        >
          <Undo2 size={11} aria-hidden="true" />
        </button>
      </GuildTooltip>
    );
  }
  if (!point) return null;
  const label = t(conversationOnly(support, point) ? "undo.action.conversation" : "undo.action");
  return (
    <>
      <button
        type="button"
        aria-label={label}
        title={label}
        onClick={() => setOpen(true)}
        className={MESSAGE_ACTION_BTN_CLASS}
      >
        <Undo2 size={11} aria-hidden="true" />
      </button>
      {open ? <UndoDialog seat={seat} point={point} support={support} onClose={() => setOpen(false)} /> : null}
    </>
  );
}
