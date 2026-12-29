/** Prompts waiting for the running turn: steer one into it, change it or remove it. */
import type { CancelQueuedPromptResult, PromptOptions, QueuedPrompt, SeatId, SteerQueuedPromptResult, UpdateQueuedPromptResult } from "@acr/shared-types";
import { Check, CornerDownRight, Pencil, RotateCw, SendHorizontal, Trash2 } from "lucide-react";
import type { ReactElement, ReactNode } from "react";
import { useCallback, useEffect, useState } from "react";

import { useI18n } from "../../../i18n";
import { rejectionMessage, toDaemonClientError } from "../../../services";
import { useGuildStore } from "../../../stores";
import { getClient } from "../../../stores/guild/support";
import { GuildButton, pushToast } from "../../../ui";
import { SentFiles } from "../../shared/SentFiles";
import { queueOutcomeNotice, type QueueOutcomeContext } from "./queueOutcomeNotice";

export function useQueuedPrompts(seatId: SeatId | null): readonly QueuedPrompt[] {
  const supported = useGuildStore((state) => state.capabilities.promptQueue);
  const session = useGuildStore((state) => `${state.sessionGen}:${state.confirmedEpoch ?? "-"}`);
  const [state, setState] = useState<{ key: string; prompts: readonly QueuedPrompt[] }>({ key: "", prompts: [] });
  const key = `${session}:${seatId ?? ""}`;
  useEffect(() => {
    if (!supported || seatId === null) return undefined;
    let cancelled = false;
    let revision = 0;
    const put = (prompts: readonly QueuedPrompt[]): void => setState({ key, prompts: [...prompts].sort((a, b) => a.position - b.position) });
    const client = getClient();
    const load = (): void => {
      const request = ++revision;
      void client.listQueuedPrompts(seatId).then((prompts) => {
        if (!cancelled && request === revision) put(prompts);
      }).catch(() => undefined);
    };
    const unsubscribe = client.subscribe((event) => {
      if (event.kind === "desktop_resynced") {
        load();
        return;
      }
      if (event.kind !== "prompt_queue_updated" || event.seatId !== seatId || event.daemonEpoch !== useGuildStore.getState().confirmedEpoch) return;
      revision += 1;
      put(event.prompts);
    });
    load();
    return () => {
      cancelled = true;
      unsubscribe();
    };
  }, [supported, seatId, key]);
  return supported && state.key === key ? state.prompts : [];
}

function IconAction({ label, icon, disabled, onClick }: { label: string; icon: ReactNode; disabled: boolean; onClick: () => void }): ReactElement {
  return (
    <GuildButton size="xs" variant="ghost" iconOnly aria-label={label} title={label} disabled={disabled} onClick={onClick}>
      {icon}
    </GuildButton>
  );
}

export function QueuedPrompts({ prompts, running, options }: { prompts: readonly QueuedPrompt[]; running: boolean; options: PromptOptions | null }): ReactElement | null {
  const { t } = useI18n();
  const [editing, setEditing] = useState<{ id: string; text: string } | null>(null);
  const [busy, setBusy] = useState(false);
  const run = useCallback(
    async (
      task: () => Promise<UpdateQueuedPromptResult | CancelQueuedPromptResult | SteerQueuedPromptResult>,
      context?: QueueOutcomeContext,
    ): Promise<boolean> => {
      setBusy(true);
      try {
        const { outcome } = await task();
        const notice = queueOutcomeNotice(outcome, context);
        if (notice !== null) pushToast({ tone: "info", title: t(notice) });
        if (outcome === "already_started") setEditing(null);
        return true;
      } catch (error) {
        pushToast({ tone: "warning", title: t("composer.queue.failed"), message: rejectionMessage(toDaemonClientError(error)) });
        return false;
      } finally {
        setBusy(false);
      }
    },
    [t],
  );
  if (prompts.length === 0) return null;
  const calls = getClient();
  const save = (prompt: QueuedPrompt, text: string): void =>
    void run(() =>
      calls.updateQueuedPrompt({
        operationId: prompt.operationId,
        expectedRevision: prompt.revision,
        text,
        attachmentIds: prompt.attachments.map(({ attachmentId }) => attachmentId),
        mentions: prompt.mentions,
      }),
    ).then((done) => {
      if (done) setEditing(null);
    });

  return (
    <ol aria-label={t("composer.queue.title", { count: prompts.length })} className="pcr-scroll flex max-h-[11rem] min-w-0 flex-col gap-1 overflow-y-auto">
      {prompts.map((prompt) => {
        const draft = editing?.id === prompt.operationId ? editing : null;
        const isCommand = prompt.isCommand === true;
        const retryingLimit = !running && prompt.held === "usage_limit";
        const canSteer =
          prompt.held !== "cli_restart" &&
          (!running ||
            (prompt.held !== "usage_limit" &&
              !isCommand &&
              options?.steer.supported === true &&
              (prompt.attachments.length === 0 || options.steer.files)));
        const note = [
          prompt.origin === "user" ? null : t(`composer.queue.from.${prompt.origin}`),
          prompt.held === null ? null : t(`composer.queue.held.${prompt.held}`),
          running && isCommand ? t("composer.queue.commandWaitsTurn") : null,
        ].filter(Boolean).join(" · ");
        return (
          <li key={prompt.operationId} className="flex min-w-0 flex-col gap-1 rounded-xl border-[1.5px] border-dashed border-gold/60 bg-parchment-elevated/80 px-2 py-1">
            {draft ? (
              <div className="flex min-w-0 items-end gap-1.5">
                <textarea
                  value={draft.text}
                  rows={2}
                  autoFocus
                  aria-label={t("composer.queue.edit")}
                  onChange={(event) => setEditing({ id: draft.id, text: event.target.value })}
                  onKeyDown={(event) => {
                    if (event.key !== "Escape") return;
                    event.preventDefault();
                    event.stopPropagation();
                    setEditing(null);
                  }}
                  className="pcr-scroll min-w-0 flex-1 resize-none rounded-xl border-[1.5px] border-gold bg-parchment-elevated px-2 py-1 text-[13px] text-ink outline-none focus-visible:ring-[3px] focus-visible:ring-sky/40"
                />
                <GuildButton
                  size="xs"
                  variant="gold"
                  iconOnly
                  aria-label={t("common.save")}
                  title={t("common.save")}
                  disabled={busy || (draft.text.trim() === "" && prompt.attachments.length === 0)}
                  onClick={() => save(prompt, draft.text.trim())}
                >
                  <Check />
                </GuildButton>
              </div>
            ) : (
              <div className="flex min-w-0 items-center gap-1">
                <span className="flex min-w-0 flex-1 flex-col" title={prompt.text}>
                  <span className="truncate text-[13px] text-ink">{prompt.text}</span>
                  {note === "" ? null : <span className="truncate text-[11px] text-ink-muted">{note}</span>}
                </span>
                {canSteer ? (
                  <GuildButton
                    size="xs"
                    variant="ghost"
                    leadingIcon={running ? <CornerDownRight /> : retryingLimit ? <RotateCw /> : <SendHorizontal />}
                    title={t(running ? "composer.queue.steer.title" : retryingLimit ? "composer.queue.retryNow.title" : "composer.queue.now")}
                    disabled={busy}
                    onClick={() => void run(() => calls.steerQueuedPrompt(prompt.operationId), { running, held: prompt.held })}
                  >
                    {t(running ? "composer.queue.steer" : retryingLimit ? "composer.queue.retryNow" : "composer.queue.now")}
                  </GuildButton>
                ) : null}
                <IconAction label={t("composer.queue.edit")} icon={<Pencil />} disabled={busy} onClick={() => setEditing({ id: prompt.operationId, text: prompt.text })} />
                <IconAction label={t("composer.queue.remove")} icon={<Trash2 />} disabled={busy} onClick={() => void run(() => calls.cancelQueuedPrompt(prompt.operationId))} />
              </div>
            )}
            <SentFiles attachments={prompt.attachments} />
          </li>
        );
      })}
    </ol>
  );
}
