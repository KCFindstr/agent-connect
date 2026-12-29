/** Asks before a CLI closes that still has known work, and names all of the work that ends with it. */
import type { ConnectionId, SeatRuntimeSnapshot } from "@acr/shared-types";
import { Unplug } from "lucide-react";
import type { ReactElement } from "react";
import { useEffect, useState } from "react";

import { useI18n } from "../../i18n";
import type { ParkedCli } from "../../stores";
import { backgroundWork } from "../../stores";
import { GuildButton, cx } from "../../ui";

/** Names the known work that ends when this CLI closes. Null when there is none. */
export function useCliWorkText(runtime: SeatRuntimeSnapshot | null): string | null {
  const { t, locale } = useI18n();
  const { tasks, subagents, approvals } = backgroundWork(runtime);
  const parts = [
    tasks > 0 ? t(tasks === 1 ? "cli.work.tasksOne" : "cli.work.tasks", { count: tasks }) : null,
    subagents > 0 ? t(subagents === 1 ? "cli.work.subagentsOne" : "cli.work.subagents", { count: subagents }) : null,
    approvals > 0 ? t(approvals === 1 ? "cli.work.approvalsOne" : "cli.work.approvals", { count: approvals }) : null,
  ].filter((part): part is string => part !== null);
  return parts.length === 0 ? null : t("cli.release.ends", { work: new Intl.ListFormat(locale, { style: "narrow" }).format(parts) });
}

/** Whether the person is being asked about this CLI. A turn, or another CLI in its place, takes the question back. */
export function useCliQuestion(cli: ParkedCli | null): { asking: boolean; ask: () => void; dismiss: () => void } {
  const connectionId = cli?.connectionId ?? null;
  const [asked, setAsked] = useState<ConnectionId | null>(null);
  useEffect(() => setAsked((current) => (current === connectionId ? current : null)), [connectionId]);
  return {
    asking: connectionId !== null && asked === connectionId,
    ask: () => setAsked(connectionId),
    dismiss: () => setAsked(null),
  };
}

export interface ReleaseCliConfirmProps {
  name: string;
  runtime: SeatRuntimeSnapshot | null;
  onConfirm: () => void;
  onCancel: () => void;
  className?: string;
}

export function ReleaseCliConfirm({ name, runtime, onConfirm, onCancel, className }: ReleaseCliConfirmProps): ReactElement {
  const { t } = useI18n();
  const title = t("cli.release.title", { name });
  const work = useCliWorkText(runtime);
  return (
    <div role="alertdialog" aria-label={title} className={cx("flex min-w-0 flex-wrap items-center justify-end gap-x-2 gap-y-1", className)}>
      <p className="min-w-0 flex-1 basis-48 text-[12px] leading-snug text-ink-soft">
        <span className="block">{title}</span>
        {work === null ? null : <span className="block">{work}</span>}
        <span className="block">{t("cli.release.processes")}</span>
      </p>
      <GuildButton size="xs" variant="ghost" onClick={onCancel}>
        {t("common.cancel")}
      </GuildButton>
      <GuildButton size="xs" variant="rose" leadingIcon={<Unplug />} onClick={onConfirm}>
        {t("cli.release.confirm")}
      </GuildButton>
    </div>
  );
}
