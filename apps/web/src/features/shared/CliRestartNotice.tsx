/** Work that waits for a new CLI, and closing the open one. Shown above every message box that reaches the agent. */
import type { SeatId } from "@acr/shared-types";
import { Unplug } from "lucide-react";
import type { ReactElement } from "react";
import { useState } from "react";

import { useI18n } from "../../i18n";
import { isCliOpen, parkedCli, useGuildStore, useRuntime, useSeat } from "../../stores";
import { GuildButton } from "../../ui";
import { ReleaseCliConfirm, useCliQuestion, useCliWorkText } from "./ReleaseCliConfirm";

/** `waiting`: the caller already knows of a message that waits, also before the runtime says so. */
export function CliRestartNotice({ seatId, waiting = false }: { seatId: SeatId; waiting?: boolean }): ReactElement | null {
  const { t } = useI18n();
  const seat = useSeat(seatId);
  const runtime = useRuntime(seatId);
  const lifecycle = useGuildStore((state) => state.capabilities.seatLifecycle);
  const releaseCli = useGuildStore((state) => state.releaseCli);
  const [closing, setClosing] = useState(false);
  const cli = lifecycle ? parkedCli(runtime) : null;
  const question = useCliQuestion(cli);
  const work = useCliWorkText(runtime);
  if (seat === null || (!waiting && runtime?.cliRestartPending !== true)) return null;

  const name = seat.displayName;
  const inTurn = lifecycle && cli === null && !closing && isCliOpen(runtime);
  const close = (): void => {
    if (cli === null) return;
    question.dismiss();
    setClosing(true);
    void releaseCli(seatId, cli).finally(() => setClosing(false));
  };
  // Without known work the text says all there is to know, so one click closes it.
  if (work !== null && question.asking)
    return <ReleaseCliConfirm name={name} runtime={runtime} className="px-0.5" onConfirm={close} onCancel={question.dismiss} />;

  return (
    <div role="status" className="flex min-w-0 flex-wrap items-center justify-end gap-x-2 gap-y-1 px-0.5">
      <p className="min-w-0 flex-1 basis-48 text-[12px] leading-snug text-ink-soft">
        {t(!lifecycle ? "cli.hold.elsewhere" : inTurn ? "cli.hold.later" : "cli.hold", { name })}
        {work !== null && lifecycle && !inTurn ? <span className="block">{work}</span> : null}
      </p>
      {lifecycle && !inTurn ? (
        <GuildButton size="xs" variant="gold" leadingIcon={<Unplug />} disabled={cli === null} loading={closing} onClick={work === null ? close : question.ask}>
          {t("cli.release")}
        </GuildButton>
      ) : null}
    </div>
  );
}
