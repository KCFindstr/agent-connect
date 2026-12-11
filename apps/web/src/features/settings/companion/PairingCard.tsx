/**
 * Device pairing: the daemon issues and stores the challenge (`create_pairing_challenge`); this card
 * renders its QR URL (with a copyable-link fallback when the QR cannot be encoded), the 6-digit code,
 * and a live expiry countdown. The Demo Sandbox simulates the challenge and is badged; connections
 * without daemon administration cannot pair. "Preview Mobile Lock Screen" rehearses the unlock UI.
 */
import { AlertTriangle, Copy, Monitor, QrCode, RefreshCw, Smartphone } from "lucide-react";
import type { ReactElement } from "react";

import { useI18n } from "../../../i18n";
import { PAIRING_TTL_MS, useCompanionConfigStore, useUiStore } from "../../../stores";
import { GuildButton, GuildGaugeBar, GuildToggle } from "../../../ui";
import { IsolatedLabel } from "../../shared/bidiSafe";
import { copyToClipboard } from "../../shared/clipboard";
import { formatCountdown, useNow } from "../../shared/useNow";
import { SettingsSection } from "../SettingsSection";
import { useCompanionAdminMode } from "./adminMode";
import { QrCodeSvg } from "./QrCodeSvg";

export function PairingCard(): ReactElement {
  const { t } = useI18n();
  const now = useNow(1000);
  const mode = useCompanionAdminMode();
  const pairing = useCompanionConfigStore((state) => state.pairing);
  const pairingBusy = useCompanionConfigStore((state) => state.pairingBusy);
  const pairingTier = useCompanionConfigStore((state) => state.pairingTier);
  const setPairingTier = useCompanionConfigStore((state) => state.setPairingTier);
  const startPairing = useCompanionConfigStore((state) => state.startPairing);
  const cancelPairing = useCompanionConfigStore((state) => state.cancelPairing);
  const lockPreview = useUiStore((state) => state.companionLockPreview);
  const setCompanionLockPreview = useUiStore((state) => state.setCompanionLockPreview);
  const setup = useCompanionConfigStore((state) => state.setup);
  const enabled = setup.activeOrigin !== null && !setup.restartNeeded;
  const ready = enabled && mode !== "unavailable" && setup.passwordConfigured;
  const remaining = pairing ? pairing.expiresAt - now : 0;
  const expired = pairing !== null && remaining <= 0;
  const code = pairing ? `${pairing.sixDigitCode.slice(0, 3)} ${pairing.sixDigitCode.slice(3)}` : "";

  return (
    <SettingsSection
      title={t("companion.pairDevice")}
      description={t(mode === "demo" ? "settings.companion.pairing.demoSubtitle" : "settings.companion.pairing.subtitle")}
      icon={<QrCode size={16} />}
    >
      {!ready ? (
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
          {pairing && !expired ? (
            <div className="flex flex-wrap items-center gap-4">
              <div className="rounded-2xl border-2 border-gold bg-white p-2 shadow-sm">
                <QrCodeSvg value={pairing.pairingUrl} label={t("settings.companion.pairing.qrLabel")} size={176} />
              </div>
              <div className="flex min-w-0 flex-1 flex-col gap-2">
                <span className="text-[11px] font-extrabold tracking-wide text-ink-muted uppercase">{t("settings.companion.pairing.code")}</span>
                <span className="pcr-display pcr-tabular text-[34px] leading-none tracking-[0.18em] text-ink" aria-label={pairing.sixDigitCode.split("").join(" ")}>
                  {code}
                </span>
                <GuildGaugeBar
                  size="sm"
                  value={Math.max(0, remaining)}
                  max={PAIRING_TTL_MS}
                  thresholds={null}
                  tone="lavender"
                  label={t("settings.companion.pairing.expires")}
                  valueText={formatCountdown(pairing.expiresAt, now)}
                />
                <p className="truncate font-mono text-[11px] text-ink-muted" title={pairing.pairingUrl}>
                  <IsolatedLabel text={pairing.pairingUrl} />
                </p>
                <div className="flex flex-wrap gap-1.5">
                  <GuildButton size="xs" variant="ghost" leadingIcon={<Copy />} onClick={() => copyToClipboard(pairing.pairingUrl)}>
                    {t("settings.companion.pairing.copyLink")}
                  </GuildButton>
                  <GuildButton size="xs" variant="ghost" leadingIcon={<RefreshCw />} loading={pairingBusy} onClick={() => void startPairing()}>
                    {t("settings.companion.pairing.regenerate")}
                  </GuildButton>
                  <GuildButton size="xs" variant="ghost" onClick={cancelPairing}>
                    {t("settings.companion.pairing.hide")}
                  </GuildButton>
                </div>
              </div>
            </div>
          ) : (
            <div className="flex flex-wrap items-center gap-2">
              <GuildButton
                size="sm"
                variant="sky"
                leadingIcon={pairingTier === "desktop" ? <Monitor /> : <Smartphone />}
                loading={pairingBusy}
                onClick={() => void startPairing()}
              >
                {expired ? t("settings.companion.pairing.again") : t("settings.companion.pairing.start")}
              </GuildButton>
              {expired ? <span className="text-[12px] font-bold text-rose-deep">{t("settings.companion.pairing.expired")}</span> : null}
            </div>
          )}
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
