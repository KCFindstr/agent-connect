/**
 * Remote Companion: transport, daemon-held (Argon2id) passphrase, daemon-issued QR + 6-digit device
 * pairing, paired devices, and the remote approval policy. Each card states whether
 * it talks to the daemon, is simulated by the Demo Sandbox, or is desktop-only on this connection.
 */
import type { ReactElement } from "react";

import { CompanionAdminNote, useCompanionAdminMode } from "./companion/adminMode";
import { ApprovalPolicyCard } from "./companion/ApprovalPolicyCard";
import { DevicesCard } from "./companion/DevicesCard";
import { PairingCard } from "./companion/PairingCard";
import { PassphraseCard } from "./companion/PassphraseCard";
import { TransportModeCard } from "./companion/TransportModeCard";

export function RemoteCompanionTab(): ReactElement {
  const mode = useCompanionAdminMode();
  return (
    <div className="flex flex-col gap-3">
      <CompanionAdminNote mode={mode} />
      <TransportModeCard />
      {mode !== "unavailable" ? (
        <div className="grid items-start gap-3 lg:grid-cols-2">
          <PassphraseCard />
          <PairingCard />
        </div>
      ) : null}
      <ApprovalPolicyCard />
      <DevicesCard />
    </div>
  );
}
