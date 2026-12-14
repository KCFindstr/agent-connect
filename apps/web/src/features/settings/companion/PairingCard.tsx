/**
 * Remote access address & permanent QR code: renders the static listener URL for either Pocket
 * Companion (`/?mode=pocket`) or Remote PC (base origin) with no expiring pairing challenge or
 * 6-digit code. Users scan/open the URL and sign in with their passphrase.
 */
import { AlertTriangle, Copy, Monitor, QrCode, Smartphone } from "lucide-react";
import type { ReactElement } from "react";

import { useI18n } from "../../../i18n";
import { useCompanionConfigStore, useUiStore } from "../../../stores";
import { GuildButton, GuildToggle } from "../../../ui";
import { IsolatedLabel } from "../../shared/bidiSafe";
import { copyToClipboard } from "../../shared/clipboard";
import { SettingsSection } from "../SettingsSection";
import { useCompanionAdminMode } from "./adminMode";
import { QrCodeSvg } from "./QrCodeSvg";

export function PairingCard(): ReactElement {
  const { t } = useI18n();
  const mode = useCompanionAdminMode();
  const pairingTier = useCompanionConfigStore((state) => state.pairingTier);
  const setPairingTier = useCompanionConfigStore((state) => state.setPairingTier);
  const lockPreview = useUiStore((state) => state.companionLockPreview);
  const setCompanionLockPreview = useUiStore((state) => state.setCompanionLockPreview);
  const setup = useCompanionConfigStore((state) => state.setup);
  const enabled = setup.activeOrigin !== null && !setup.restartNeeded;
  const ready = enabled && mode !== "unavailable" && setup.passwordConfigured;
  const normalizedOrigin = setup.activeOrigin ? setup.activeOrigin.replace(/\/+$/, "") : null;
  const accessUrl = normalizedOrigin
    ? pairingTier === "pocket"
      ? `${normalizedOrigin}/?mode=pocket`
      : normalizedOrigin
    : null;

  return (
    <SettingsSection
      title={t("companion.pairDevice")}
      description={t(mode === "demo" ? "settings.companion.pairing.demoSubtitle" : "settings.companion.pairing.subtitle")}
      icon={<QrCode size={16} />}
    >
      {!ready || !accessUrl ? (
        mode === "unavailable" ? null : (
          <p className="rounded-2xl border border-gold/55 bg-vellum/60 px-3 py-2 text-[12.5px] text-ink-muted">
            {t(enabled ? "settings.companion.pairing.needPassphrase" :
              setup.startupError ? "settings.companion.setup.failed" :
                setup.restartNeeded ? "settings.companion.setup.pending" : "settings.companion.pairing.enableTransport")}
          </p>
        )
      ) : (
        <div className="flex flex-col gap-3">
          <div className="flex flex-col gap-1.5">
            <div role="radiogroup" aria-label={t("settings.companion.pairing.tier.label")} className="flex flex-wrap gap-1.5">
              <GuildButton
                size="xs"
                role="radio"
                aria-checked={pairingTier === "pocket"}
                variant={pairingTier === "pocket" ? "sky" : "ghost"}
                leadingIcon={<Smartphone size={14} />}
                onClick={() => setPairingTier("pocket")}
              >
                {t("settings.companion.pairing.tier.pocket")}
              </GuildButton>
              <GuildButton
                size="xs"
                role="radio"
                aria-checked={pairingTier === "desktop"}
                variant={pairingTier === "desktop" ? "gold" : "ghost"}
                leadingIcon={<Monitor size={14} />}
                onClick={() => setPairingTier("desktop")}
              >
                {t("settings.companion.pairing.tier.desktop")}
              </GuildButton>
            </div>
            <p className="text-[12px] leading-snug text-ink-muted">
              {t(pairingTier === "desktop" ? "settings.companion.pairing.tier.desktopHint" : "settings.companion.pairing.tier.pocketHint")}
            </p>
            {pairingTier === "desktop" ? (
              <div
                role="alert"
                className="flex items-start gap-2 rounded-2xl border-2 border-gold/75 bg-gold/14 px-3 py-2 text-[12px] leading-snug text-ink"
              >
                <AlertTriangle size={15} aria-hidden="true" className="mt-0.5 flex-none text-amber-deep" />
                <div className="min-w-0 flex-1 space-y-1">
                  <p>{t("settings.companion.pairing.desktopWarning")}</p>
                  {setup.activeOrigin?.startsWith("http://") ? (
                    <p className="font-bold text-amber-deep">{t("settings.companion.pairing.desktopHttpWarning")}</p>
                  ) : null}
                </div>
              </div>
            ) : null}
          </div>
          <div className="flex flex-wrap items-center gap-4">
            <div className="rounded-2xl border-2 border-gold bg-[#ffffff] p-2 shadow-sm">
              <QrCodeSvg value={accessUrl} label={t("settings.companion.pairing.qrLabel")} size={176} />
            </div>
            <div className="flex min-w-0 flex-1 flex-col gap-2">
              <p className="break-all font-mono text-[11.5px] font-semibold text-ink" title={accessUrl}>
                <IsolatedLabel text={accessUrl} />
              </p>
              <div className="flex flex-wrap gap-1.5">
                <GuildButton size="xs" variant="ghost" leadingIcon={<Copy />} onClick={() => copyToClipboard(accessUrl)}>
                  {t("settings.companion.pairing.copyLink")}
                </GuildButton>
              </div>
            </div>
          </div>
        </div>
      )}
      {mode !== "demo" ? null : (
        <GuildToggle
          size="sm"
          tone="lavender"
          checked={lockPreview}
          onChange={setCompanionLockPreview}
          label={t("settings.companion.lockPreview")}
          description={t("settings.companion.lockPreview.description")}
        />
      )}
    </SettingsSection>
  );
}
