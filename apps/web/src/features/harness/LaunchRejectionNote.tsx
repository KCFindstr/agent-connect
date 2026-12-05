/** Why this agent's CLI refused to start, shown until she connects. */
import type { SeatInstance } from "@acr/shared-types";
import { PlugZap } from "lucide-react";
import type { ReactElement } from "react";

import { useI18n } from "../../i18n";
import { launchRejectionText, useHarnessHealth, useUiStore } from "../../stores";
import { GuildButton } from "../../ui";

export interface LaunchRejectionNoteProps {
  seat: SeatInstance;
  /** Offer the way to the CLI checks. */
  action?: boolean;
}

export function LaunchRejectionNote({ seat, action = true }: LaunchRejectionNoteProps): ReactElement | null {
  const { t } = useI18n();
  const rejection = useHarnessHealth((state) => state.rejections[seat.seatId] ?? null);
  if (rejection === null) return null;
  return (
    <div role="alert" className="flex flex-col items-start gap-1.5 rounded-2xl border-2 border-rose bg-rose/10 p-3">
      <p className="pcr-display text-[14px] leading-tight text-rose-deep">{t("harness.launch.title", { name: seat.displayName })}</p>
      <p className="text-[12.5px] leading-snug text-ink">{launchRejectionText(rejection, seat.displayName)}</p>
      {action ? (
        <GuildButton size="xs" variant="sky" leadingIcon={<PlugZap />} onClick={() => useUiStore.getState().setSettingsOpen(true, "harnesses")}>
          {t("harness.launch.openHealth")}
        </GuildButton>
      ) : null}
    </div>
  );
}
