/** Paired Companion devices (`DeviceGrant`): last seen, WebAuthn passkey badge, scopes, 1-click revoke. */
import type { DeviceGrant } from "@acr/shared-types";
import { Fingerprint, Smartphone, Unplug } from "lucide-react";
import type { ReactElement } from "react";
import { useState } from "react";

import { useI18n } from "../../../i18n";
import { useGuildStore } from "../../../stores";
import { GuildBadge, GuildButton, cx } from "../../../ui";
import { IsolatedLabel } from "../../shared/bidiSafe";
import { useFormatters } from "../../shared/format";
import { SettingsSection } from "../SettingsSection";

function DeviceRow({ device }: { device: DeviceGrant }): ReactElement {
  const { t } = useI18n();
  const { relative } = useFormatters();
  const revokeDevice = useGuildStore((state) => state.revokeDevice);
  const canRevoke = useGuildStore((state) => state.capabilities.deviceRevocation);
  const [busy, setBusy] = useState(false);
  const revoked = device.revokedAt !== null;

  const revoke = async (): Promise<void> => {
    setBusy(true);
    await revokeDevice(device.deviceId);
    setBusy(false);
  };

  return (
    <li className={cx("flex flex-wrap items-center gap-2 rounded-2xl border-2 bg-parchment-elevated px-3 py-2", revoked ? "border-gold/25 opacity-70" : "border-gold/50")}>
      <Smartphone size={18} aria-hidden="true" className="flex-none text-ink-soft" />
      <div className="min-w-0 flex-1">
        <p className="flex flex-wrap items-center gap-1.5">
          <span className={cx("pcr-display truncate text-[13.5px] text-ink", revoked && "line-through")}>
            <IsolatedLabel text={device.label} />
          </span>
          {device.hasWebauthnCredential ? (
            <GuildBadge size="sm" tone="mint" icon={<Fingerprint size={11} strokeWidth={2.6} />}>
              {t("settings.companion.devices.passkey")}
            </GuildBadge>
          ) : null}
          {revoked ? <GuildBadge size="sm" tone="rose" variant="solid">{t("companion.revoked")}</GuildBadge> : null}
        </p>
        <p className="text-[11.5px] text-ink-muted">
          {device.lastSeenAt ? t("companion.lastSeen", { time: relative(device.lastSeenAt) }) : t("companion.neverSeen")}
          {" · "}
          {t("settings.companion.devices.paired", { time: relative(device.createdAt) })}
        </p>
        <ul aria-label={t("settings.companion.devices.scopes")} className="mt-1 flex flex-wrap gap-1">
          {device.scopes.map((scope) => (
            <li key={scope}>
              <GuildBadge size="sm" tone="sky" variant="outline" className="font-mono">{scope}</GuildBadge>
            </li>
          ))}
        </ul>
      </div>
      {revoked ? null : (
        <GuildButton
          size="xs"
          variant="rose"
          leadingIcon={<Unplug />}
          loading={busy}
          disabled={!canRevoke}
          title={canRevoke ? undefined : t("settings.companion.devices.revokePending")}
          onClick={() => void revoke()}
          aria-label={`${t("companion.revoke")}: ${device.label}`}
        >
          {t("companion.revoke")}
        </GuildButton>
      )}
    </li>
  );
}

export function DevicesCard(): ReactElement {
  const { t } = useI18n();
  const devices = useGuildStore((state) => state.companionDevices);
  const active = devices.filter((device) => device.revokedAt === null).length;
  return (
    <SettingsSection
      title={t("companion.devices")}
      icon={<Smartphone size={16} />}
      actions={<span className="text-[12px] font-bold">{t("settings.companion.devices.active", { count: active })}</span>}
    >
      {devices.length === 0 ? (
        <p className="text-[12.5px] text-ink-muted">{t("settings.companion.devices.empty")}</p>
      ) : (
        <ul className="flex flex-col gap-2">
          {devices.map((device) => (
            <DeviceRow key={device.deviceId} device={device} />
          ))}
        </ul>
      )}
    </SettingsSection>
  );
}
