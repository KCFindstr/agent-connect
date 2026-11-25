/**
 * Desktop-only PTY handoff (lazy-loaded; mounts only while the Terminal tab is active). Shows the
 * opaque `TerminalHandoffLease` and quick-launches `pty_only` commands. Owns the `terminal` focus scope.
 */
import type { SeatInstance, TerminalHandoffLease } from "@agc/shared-types";
import { SquareTerminal } from "lucide-react";
import type { ReactElement } from "react";
import { useState } from "react";

import { useRegisterFocusScope } from "../../hooks";
import type { TranslateFn } from "../../i18n";
import { useI18n } from "../../i18n";
import { useGuildStore } from "../../stores";
import { GuildBadge, GuildButton } from "../../ui";
import { useFormatters } from "../shared/format";
import { OakConsole } from "../shared/OakConsole";

/** Aligned, fully localized lease summary for the console (P2-04). */
function leaseConsoleText(lease: TerminalHandoffLease, t: TranslateFn, expiresIn: string): string {
  const rows: ReadonlyArray<readonly [string, string]> = [
    [t("terminal.lease"), lease.leaseId],
    [t("terminal.command"), lease.commandId],
    [t("terminal.stateLabel"), t(`terminal.state.${lease.state}`)],
    [t("terminal.sessionLabel"), lease.sameSessionSupported ? t("terminal.sameSession") : t("terminal.newSession")],
  ];
  const width = Math.max(...rows.map(([label]) => label.length)) + 2;
  const lines = rows.map(([label, value]) => `${label.padEnd(width)}${value}`);
  return [...lines, t("terminal.expires", { time: expiresIn }), "", `# ${t("terminal.sealed")}`].join("\n");
}

export interface TerminalTabProps {
  seat: SeatInstance;
}

export default function TerminalTab({ seat }: TerminalTabProps): ReactElement {
  const { t } = useI18n();
  const { relative } = useFormatters();
  const [focused, setFocused] = useState(false);
  useRegisterFocusScope("terminal", focused);
  const lease = useGuildStore((state) => state.terminalLeases[seat.seatId] ?? null);
  const catalog = useGuildStore((state) => state.commandCatalogsBySeat[seat.seatId] ?? null);
  const transportMode = useGuildStore((state) => state.transportMode);
  const invokeSlashCommand = useGuildStore((state) => state.invokeSlashCommand);
  const ptyCommands = (catalog?.entries ?? []).filter((entry) => entry.execClass === "pty_only");
  const remote = transportMode === "companion";

  return (
    <div
      className="flex flex-col gap-3"
      onFocus={() => setFocused(true)}
      onBlur={(event) => {
        if (!event.currentTarget.contains(event.relatedTarget)) setFocused(false);
      }}
    >
      <OakConsole
        label={
          <>
            <SquareTerminal size={13} aria-hidden="true" />
            {t("terminal.title")}
          </>
        }
        wrap
      >
        {lease ? leaseConsoleText(lease, t, relative(lease.expiresAt)) : `$ ${t("terminal.noLease")}`}
      </OakConsole>
      {lease ? (
        <GuildBadge size="sm" tone={lease.state === "aborted" ? "rose" : lease.state === "completed" ? "mint" : "lavender"} className="self-start">
          {t(`terminal.state.${lease.state}`)}
        </GuildBadge>
      ) : null}
      <section className="flex flex-col gap-2">
        <h3 className="pcr-display text-[13px] text-ink-soft">{t("terminal.ptyCommands")}</h3>
        {remote ? <p className="text-[12px] font-bold text-rose-deep">{t("terminal.desktopOnly")}</p> : null}
        {ptyCommands.length === 0 ? <p className="text-[12.5px] text-ink-muted">{t("terminal.noPty")}</p> : null}
        <ul className="flex flex-col gap-1.5">
          {ptyCommands.map((entry) => (
            <li key={entry.commandId} className="flex items-center gap-2 rounded-xl border-2 border-oak/50 bg-parchment-elevated px-3 py-1.5">
              <code className="font-mono text-[13px] font-extrabold text-ink">{entry.nativeSpelling}</code>
              <span className="min-w-0 flex-1 truncate text-[12px] text-ink-muted">{entry.description}</span>
              <GuildButton size="xs" variant="wood" disabled={remote} onClick={() => void invokeSlashCommand(seat.seatId, entry, "")}>
                {t("terminal.launch")}
              </GuildButton>
            </li>
          ))}
        </ul>
      </section>
    </div>
  );
}
