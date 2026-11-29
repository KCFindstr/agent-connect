/**
 * Remote Companion: transport, daemon-held (Argon2id) passphrase, daemon-issued QR + 6-digit device
 * pairing, paired devices, the remote approval policy, and standing grants. Each card states whether
 * it talks to the daemon, is simulated by the Demo Sandbox, or is desktop-only on this connection.
 */
import type { ReactElement } from "react";

import { useI18n } from "../../i18n";
import { useCompanionConfigStore } from "../../stores";
import { CompanionAdminNote, useCompanionAdminMode } from "./companion/adminMode";
import { ApprovalPolicyCard } from "./companion/ApprovalPolicyCard";
import { DevicesCard } from "./companion/DevicesCard";
import { PairingCard } from "./companion/PairingCard";
import { PassphraseCard } from "./companion/PassphraseCard";
import { StandingGrantsCard } from "./companion/StandingGrantsCard";
import { TransportModeCard } from "./companion/TransportModeCard";

export function RemoteCompanionTab(): ReactElement {
  const { t } = useI18n();
  const mode = useCompanionAdminMode();
  const disabled = useCompanionConfigStore((state) => state.config.transportMode === "disabled");
  return (
    <div className="flex flex-col gap-3">
      <CompanionAdminNote mode={mode} />
      {disabled ? (
        <p role="note" className="rounded-2xl border-2 border-sky/50 bg-sky/8 px-3 py-2 text-[12.5px] text-ink-soft">
          {t("companion.disabledNotice")}
        </p>
      ) : null}
      <TransportModeCard />
      <div className="grid gap-3 lg:grid-cols-2">
        <PassphraseCard />
        <PairingCard />
      </div>
      <ApprovalPolicyCard />
      <DevicesCard />
      <StandingGrantsCard />
    </div>
  );
}
