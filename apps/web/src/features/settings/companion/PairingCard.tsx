/**
 * Remote access pairing panel:
 * - Pocket Companion (restricted): issues a single-use pairing QR/link (`?challenge=<id>&code=<code>`)
 *   requiring NO host passphrase and staying persistently signed in across refreshes.
 * - Remote PC (Full Dev): displays the permanent host URL + QR code protected by the host passphrase.
 */
import { AlertTriangle, Copy, EyeOff, Monitor, QrCode, RefreshCw, Smartphone } from "lucide-react";
import type { ReactElement } from "react";

import { useI18n } from "../../../i18n";
import { PAIRING_TTL_MS, useCompanionConfigStore, useUiStore } from "../../../stores";
import { GuildButton, GuildToggle } from "../../../ui";
import { IsolatedLabel } from "../../shared/bidiSafe";
import { copyToClipboard } from "../../shared/clipboard";
import { useNow } from "../../shared/useNow";
import { SettingsSection } from "../SettingsSection";
import { useCompanionAdminMode } from "./adminMode";
import { QrCodeSvg } from "./QrCodeSvg";

function formatCountdown(remainingMs: number): string {
  const totalSecs = Math.max(0, Math.ceil(remainingMs / 1000));
  const mins = Math.floor(totalSecs / 60);
  const secs = totalSecs % 60;
  return `${mins}:${String(secs).padStart(2, "0")}`;
}

export function PairingCard(): ReactElement {
  const { t } = useI18n();
  const mode = useCompanionAdminMode();
  const now = useNow(1000);
  const pairingTier = useCompanionConfigStore((state) => state.pairingTier);
  const setPairingTier = useCompanionConfigStore((state) => state.setPairingTier);
  const pairing = useCompanionConfigStore((state) => state.pairing);
  const pairingBusy = useCompanionConfigStore((state) => state.pairingBusy);
  const startPairing = useCompanionConfigStore((state) => state.startPairing);
  const cancelPairing = useCompanionConfigStore((state) => state.cancelPairing);
  const lockPreview = useUiStore((state) => state.companionLockPreview);
  const setCompanionLockPreview = useUiStore((state) => state.setCompanionLockPreview);
  const setup = useCompanionConfigStore((state) => state.setup);
  const enabled = setup.activeOrigin !== null && !setup.restartNeeded;
  const normalizedOrigin = setup.activeOrigin ? setup.activeOrigin.replace(/\/+$/, "") : null;
  const pocketRemainingMs = pairing ? pairing.expiresAt - now : 0;
  const pocketExpired = pairing !== null && pocketRemainingMs <= 0;
  const pocketProgress = pairing ? Math.max(0, Math.min(100, (pocketRemainingMs / PAIRING_TTL_MS) * 100)) : 0;
  const desktopReady = enabled && mode !== "unavailable" && setup.passwordConfigured && normalizedOrigin !== null;
  const pocketReady = enabled && mode !== "unavailable" && normalizedOrigin !== null;

  return (
    <SettingsSection
      title={t("companion.pairDevice")}
      description={t(mode === "demo" ? "settings.companion.pairing.demoSubtitle" : "settings.companion.pairing.subtitle")}
      icon={<QrCode size={16} />}
    >
      {!enabled || !normalizedOrigin ? (
        mode === "unavailable" ? null : (
          <p className="rounded-2xl border border-gold/55 bg-vellum/60 px-3 py-2 text-[12.5px] text-ink-muted">
            {t(
              setup.startupError
                ? "settings.companion.setup.failed"
                : setup.restartNeeded
                  ? "settings.companion.setup.pending"
                  : "settings.companion.pairing.enableTransport",
            )}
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
              {t(pairingTier === "desktop" ? "settings.companion.pairing.tier.desktopHint" : "settings.companion.pairing.pocketOneTimeHint")}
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

          {pairingTier === "pocket" ? (
            !pocketReady ? null : pairing && !pocketExpired ? (
              <div className="flex flex-wrap items-center gap-4">
                <div className="rounded-2xl border-2 border-gold bg-[#ffffff] p-2 shadow-sm">
                  <QrCodeSvg value={pairing.pairingUrl} label={t("settings.companion.pairing.qrLabel")} size={176} />
                </div>
                <div className="flex min-w-0 flex-1 flex-col gap-2">
                  <div className="flex items-center justify-between text-[12px] font-bold text-ink">
                    <span>{t("settings.companion.pairing.expires")}</span>
                    <span className="font-mono">{formatCountdown(pocketRemainingMs)}</span>
                  </div>
                  <div className="h-2 w-full overflow-hidden rounded-full bg-gold/25">
                    <div className="h-full rounded-full bg-sky transition-[width] duration-500" style={{ width: `${pocketProgress}%` }} />
                  </div>
                  <p className="truncate font-mono text-[11.5px] font-semibold text-ink-soft" title={pairing.pairingUrl}>
                    <IsolatedLabel text={pairing.pairingUrl} />
                  </p>
                  <div className="flex flex-wrap gap-1.5">
                    <GuildButton size="xs" variant="ghost" leadingIcon={<Copy />} onClick={() => copyToClipboard(pairing.pairingUrl)}>
                      {t("settings.companion.pairing.copyLink")}
                    </GuildButton>
                    <GuildButton size="xs" variant="ghost" leadingIcon={<RefreshCw />} loading={pairingBusy} onClick={() => void startPairing("pocket")}>
                      {t("settings.companion.pairing.regenerate")}
                    </GuildButton>
                    <GuildButton size="xs" variant="ghost" leadingIcon={<EyeOff />} onClick={cancelPairing}>
                      {t("settings.companion.pairing.hide")}
                    </GuildButton>
                  </div>
                </div>
              </div>
            ) : (
              <div className="flex flex-wrap items-center gap-2">
                {pocketExpired ? <p className="text-[12px] font-semibold text-rose-deep">{t("settings.companion.pairing.expired")}</p> : null}
                <GuildButton
                  size="sm"
                  variant="sky"
                  leadingIcon={<QrCode size={15} />}
                  loading={pairingBusy}
                  onClick={() => void startPairing("pocket")}
                >
                  {t(pocketExpired ? "settings.companion.pairing.again" : "settings.companion.pairing.start")}
                </GuildButton>
              </div>
            )
          ) : !desktopReady ? (
            <p className="rounded-2xl border border-gold/55 bg-vellum/60 px-3 py-2 text-[12.5px] text-ink-muted">
              {t("settings.companion.pairing.needPassphrase")}
            </p>
          ) : (
            <div className="flex flex-wrap items-center gap-4">
              <div className="rounded-2xl border-2 border-gold bg-[#ffffff] p-2 shadow-sm">
                <QrCodeSvg value={normalizedOrigin} label={t("settings.companion.pairing.qrLabel")} size={176} />
              </div>
              <div className="flex min-w-0 flex-1 flex-col gap-2">
                <p className="break-all font-mono text-[11.5px] font-semibold text-ink" title={normalizedOrigin}>
                  <IsolatedLabel text={normalizedOrigin} />
                </p>
                <div className="flex flex-wrap gap-1.5">
                  <GuildButton size="xs" variant="ghost" leadingIcon={<Copy />} onClick={() => copyToClipboard(normalizedOrigin)}>
                    {t("settings.companion.pairing.copyLink")}
                  </GuildButton>
                </div>
              </div>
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
