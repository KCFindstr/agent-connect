/**
 * Remote Companion: transport, daemon-held (Argon2id) passphrase, daemon-issued QR / link device
 * pairing, paired devices, current remote session sign-out, and the remote approval policy.
 */
import { LogOut } from "lucide-react";
import type { ReactElement } from "react";

import { useI18n } from "../../i18n";
import { useGuildStore } from "../../stores";
import { GuildButton } from "../../ui";
import { useCompanionSignOut } from "../companion/useCompanionSignOut";
import { SettingsSection } from "./SettingsSection";
import { CompanionAdminNote, useCompanionAdminMode } from "./companion/adminMode";
import { ApprovalPolicyCard } from "./companion/ApprovalPolicyCard";
import { DevicesCard } from "./companion/DevicesCard";
import { PairingCard } from "./companion/PairingCard";
import { PassphraseCard } from "./companion/PassphraseCard";
import { TransportModeCard } from "./companion/TransportModeCard";

export function RemoteCompanionTab(): ReactElement {
  const { t } = useI18n();
  const mode = useCompanionAdminMode();
  const liveCompanion = useGuildStore((state) => state.transportMode === "companion");
  const { ask, dialog } = useCompanionSignOut();
  return (
    <div className="flex flex-col gap-3">
      <CompanionAdminNote mode={mode} />
      {liveCompanion ? (
        <SettingsSection
          title={t("settings.companion.session.title")}
          description={t("settings.companion.session.description")}
          icon={<LogOut size={16} />}
        >
          <div>
            <GuildButton size="sm" variant="rose" leadingIcon={<LogOut />} onClick={ask}>
              {t("pocket.signOut")}
            </GuildButton>
          </div>
          {dialog}
        </SettingsSection>
      ) : null}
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
