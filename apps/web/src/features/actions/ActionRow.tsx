/** One project quest: send it, see how the last run went, change it. */
import type { ActionRun, ActionRunState, ProjectAction } from "@acr/shared-types";
import { ArrowDown, ArrowUp, Pencil, Play, Square, Swords, Trash2 } from "lucide-react";
import type { ReactElement } from "react";
import { useState } from "react";

import { useImeGuard } from "../../hooks";
import { useI18n } from "../../i18n";
import type { JewelTone } from "../../ui";
import { GuildBadge, GuildButton, GuildTextField, cx } from "../../ui";
import { useFormatters } from "../shared/format";

const RUN_TONE: Readonly<Record<ActionRunState, JewelTone>> = { running: "sky", succeeded: "mint", failed: "rose", stopped: "gold", interrupted: "gold" };

function RunBadge({ run, total }: { run: ActionRun; total: number }): ReactElement {
  const { t } = useI18n();
  const { relative } = useFormatters();
  const label =
    run.state === "running"
      ? t("actions.run.progress", { sent: run.stepsSent, total })
      : run.state === "succeeded"
        ? t("actions.run.sent")
        : t(`actions.run.${run.state}`);
  return (
    <span className="flex min-w-0 items-center gap-1.5">
      <GuildBadge size="sm" tone={RUN_TONE[run.state]}>
        {label}
      </GuildBadge>
      <span className="truncate text-[11.5px] text-ink-muted">{relative(run.endedAt ?? run.startedAt)}</span>
    </span>
  );
}

export interface ActionRowProps {
  action: ProjectAction;
  editable: boolean;
  busy: boolean;
  first: boolean;
  last: boolean;
  onRun: (inputs: Record<string, string>) => void;
  onStop: (runId: string) => void;
  onEdit: () => void;
  onDelete: () => void;
  onMove: (by: -1 | 1) => void;
}

export function ActionRow({ action, editable, busy, first, last, onRun, onStop, onEdit, onDelete, onMove }: ActionRowProps): ReactElement {
  const { t } = useI18n();
  const [asking, setAsking] = useState(false);
  const [removing, setRemoving] = useState(false);
  const ime = useImeGuard();
  const [values, setValues] = useState<Record<string, string>>({});
  const run = action.lastRun;
  const running = run?.state === "running" ? run : null;
  const broken = action.state === "broken";
  const waits = action.steps.some(({ waitForPrevious }) => waitForPrevious);

  const start = (): void => {
    setAsking(false);
    onRun(Object.fromEntries(action.inputs.map(({ key, defaultValue }) => [key, values[key] ?? defaultValue])));
  };
  return (
    <li className="flex min-w-0 flex-col gap-2 rounded-2xl border-2 border-gold/50 bg-parchment-elevated px-3 py-2">
      <div className="flex min-w-0 flex-wrap items-center gap-x-3 gap-y-1.5">
        <Swords size={18} aria-hidden="true" className="flex-none text-oak" />
        <div className="flex min-w-0 flex-1 basis-56 flex-col">
          <span className="pcr-display truncate text-[14px] text-ink">{action.name}</span>
          <span className="truncate text-[12px] text-ink-muted">
            {t(action.steps.length === 1 ? "actions.steps.one" : waits ? "actions.steps.inOrder" : "actions.steps.count", { count: action.steps.length })}
          </span>
        </div>
        {broken && action.brokenReason !== null ? (
          <GuildBadge size="sm" tone="rose">
            {t(`actions.broken.${action.brokenReason}`)}
          </GuildBadge>
        ) : run ? (
          <RunBadge run={run} total={action.steps.length} />
        ) : null}
        <div className="flex flex-none items-center gap-1">
          {editable ? (
            <>
              <GuildButton size="xs" variant="ghost" iconOnly disabled={first || busy} className={cx(first && "invisible")} aria-label={t("actions.moveUp")} title={t("actions.moveUp")} onClick={() => onMove(-1)}>
                <ArrowUp />
              </GuildButton>
              <GuildButton size="xs" variant="ghost" iconOnly disabled={last || busy} className={cx(last && "invisible")} aria-label={t("actions.moveDown")} title={t("actions.moveDown")} onClick={() => onMove(1)}>
                <ArrowDown />
              </GuildButton>
              <GuildButton size="xs" variant="ghost" iconOnly disabled={busy} aria-label={t("actions.edit")} title={t("actions.edit")} onClick={onEdit}>
                <Pencil />
              </GuildButton>
              <GuildButton size="xs" variant="ghost" iconOnly disabled={busy} aria-label={t("actions.delete")} title={t("actions.delete")} onClick={() => setRemoving(true)}>
                <Trash2 />
              </GuildButton>
            </>
          ) : null}
          {running ? (
            <GuildButton size="sm" variant="rose" leadingIcon={<Square />} onClick={() => onStop(running.runId)}>
              {t("actions.stop")}
            </GuildButton>
          ) : (
            <GuildButton size="sm" variant="mint" leadingIcon={<Play />} disabled={broken || busy} onClick={() => (action.inputs.length > 0 ? setAsking((value) => !value) : start())}>
              {t("actions.run")}
            </GuildButton>
          )}
        </div>
      </div>
      {editable && removing ? (
        <div role="alertdialog" aria-label={t("actions.delete")} className="flex flex-wrap items-center gap-2 border-t border-gold/30 pt-2">
          <p className="min-w-0 flex-1 text-[12.5px] text-ink">{t("actions.delete.ask", { name: action.name })}</p>
          <GuildButton size="xs" variant="ghost" onClick={() => setRemoving(false)}>
            {t("common.cancel")}
          </GuildButton>
          <GuildButton size="xs" variant="rose" onClick={onDelete}>
            {t("actions.delete")}
          </GuildButton>
        </div>
      ) : null}
      {asking && running === null ? (
        <form {...ime.compositionHandlers} onSubmit={ime.guardSubmit(start)} className="flex min-w-0 flex-wrap items-end gap-2 border-t border-gold/30 pt-2">
          {action.inputs.map(({ key, label, defaultValue }) => (
            <GuildTextField key={key} size="sm" className="min-w-[10rem] flex-1" label={label.trim() === "" ? key : label} value={values[key] ?? defaultValue} onValueChange={(value) => setValues((current) => ({ ...current, [key]: value }))} />
          ))}
          <GuildButton size="sm" variant="mint" type="submit" leadingIcon={<Play />}>
            {t("actions.run")}
          </GuildButton>
        </form>
      ) : null}
    </li>
  );
}
