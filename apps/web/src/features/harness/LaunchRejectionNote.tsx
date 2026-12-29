/** Why this agent's CLI refused to start, shown until she connects. */
import type { SeatInstance } from "@acr/shared-types";
import { PlugZap } from "lucide-react";
import type { ReactElement } from "react";

import { useI18n } from "../../i18n";
import { cliSettingsTab, healthFor, launchRejectionText, useHarnessHealth, useUiStore } from "../../stores";
import { GuildButton } from "../../ui";
import { HarnessSignInControls } from "./HarnessHealthList";

export interface LaunchRejectionNoteProps {
  seat: SeatInstance;
  /** Offer the way to the CLI checks. */
  action?: boolean;
}

export function LaunchRejectionNote({ seat, action = true }: LaunchRejectionNoteProps): ReactElement | null {
  const { t } = useI18n();
  const rejection = useHarnessHealth((state) => state.rejections[seat.seatId] ?? null);
  const harnessHealth = useHarnessHealth((state) => healthFor(state.health, seat.harness));
  const signedOut = rejection?.code === "HARNESS_SIGNED_OUT" || harnessHealth?.state === "signed_out";
  if (rejection === null && !signedOut) return null;
  const title = rejection
    ? t("harness.launch.title", { name: seat.displayName })
    : t("harness.signedOut.bannerTitle", { name: t(`settings.harness.name.${seat.harness}`) });
  const body = rejection
    ? launchRejectionText(rejection, seat.displayName)
    : t("harness.launch.HARNESS_SIGNED_OUT");
  return (
    <div role="alert" className="flex flex-col items-start gap-1.5 rounded-2xl border-2 border-rose bg-rose/10 p-3">
      <p className="pcr-display text-[14px] leading-tight text-rose-deep">{title}</p>
      <p className="text-[12.5px] leading-snug text-ink">{body}</p>
      <div className="flex flex-wrap items-center gap-1.5">
        {signedOut ? <HarnessSignInControls harness={seat.harness} prominent /> : null}
        {action ? (
          <GuildButton size="xs" variant="sky" leadingIcon={<PlugZap />} onClick={() => useUiStore.getState().setSettingsOpen(true, cliSettingsTab(seat.harness))}>
            {t("harness.launch.openHealth")}
          </GuildButton>
        ) : null}
      </div>
    </div>
  );
}
