/**
 * Pocket Companion lock screen.
 *
 * Live Companion (P0-05, P1-01): the ONLY ways in are daemon-verified — device enrollment
 * (passphrase + daemon-issued challenge + 6-digit code → `POST /api/v1/auth/enroll`) or a server
 * session check while this tab still holds its in-memory write key. Success rehydrates the store at
 * once; any later `401` / revocation returns here. There is no browser-side passphrase or passkey
 * shortcut.
 *
 * Preview (manual lock on the desktop app or the Demo Sandbox): an unmistakably badged rehearsal —
 * nothing is verified and nothing is granted.
 */
import { KeyRound, LockKeyholeOpen, RefreshCw, Smartphone, X } from "lucide-react";
import type { ReactElement } from "react";
import { useId, useState } from "react";
import { createPortal } from "react-dom";

import { useImeGuard, useRegisterFocusScope } from "../../hooks";
import { useI18n } from "../../i18n";
import { toDaemonClientError } from "../../services";
import { useCompanionConfigStore, useGuildStore, useUiStore } from "../../stores";
import { GuildAssetIcon, GuildBadge, GuildButton, GuildPanel, GuildTextField } from "../../ui";
import { useNow } from "../shared/useNow";
import { canResumeSession, challengeFromLocation, enrollThisDevice, resumeServerSession } from "./unlockFlow";

const MAX_ATTEMPTS = 5;
const COOLDOWN_MS = 30_000;

export function CompanionUnlockGate(): ReactElement {
  const { t, locale, setLocale } = useI18n();
  const titleId = useId();
  const now = useNow(1000);
  const ime = useImeGuard();
  useRegisterFocusScope("modal", true);
  const transportMode = useGuildStore((state) => state.transportMode);
  const rehydrate = useGuildStore((state) => state.rehydrate);
  const pairing = useCompanionConfigStore((state) => state.pairing);
  const setCompanionUnlocked = useUiStore((state) => state.setCompanionUnlocked);
  const setCompanionLockPreview = useUiStore((state) => state.setCompanionLockPreview);
  const live = transportMode === "companion";
  const [passphrase, setPassphrase] = useState("");
  const [code, setCode] = useState("");
  const [challengeId, setChallengeId] = useState(() => challengeFromLocation() ?? "");
  const [label, setLabel] = useState(() => t("unlock.defaultDevice"));
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [failures, setFailures] = useState(0);
  const [cooldownUntil, setCooldownUntil] = useState(0);
  const coolingDown = cooldownUntil > now;
  const resumable = live && canResumeSession();

  const fail = (message: string): void => {
    setError(message);
    setPassphrase("");
    const next = failures + 1;
    setFailures(next);
    if (next >= MAX_ATTEMPTS) {
      setFailures(0);
      setCooldownUntil(Date.now() + COOLDOWN_MS);
      setError(t("unlock.cooldown", { seconds: COOLDOWN_MS / 1000 }));
    }
  };

  const succeed = async (): Promise<void> => {
    setPassphrase("");
    setCode("");
    setError(null);
    // Start rehydration first: it synchronously leaves the `unauthorized` state, so the App's re-lock
    // effect cannot observe "unlocked while still rejected" in between.
    const rehydrated = live ? rehydrate() : Promise.resolve();
    setCompanionUnlocked(true);
    await rehydrated;
  };

  const enroll = async (): Promise<void> => {
    if (busy || coolingDown || !passphrase) return;
    if (!/^\d{6}$/.test(code)) {
      setError(t("unlock.codeInvalid"));
      return;
    }
    setBusy(true);
    try {
      if (live) {
        const challenge = challengeId.trim();
        if (!challenge) return fail(t("unlock.noChallenge"));
        await enrollThisDevice({ passphrase, challengeId: challenge, sixDigitCode: code, deviceLabel: label.trim() || t("unlock.defaultDevice") });
        await succeed();
        return;
      }
      // Preview: only rehearses the daemon-issued code shown in Settings; nothing is granted.
      if (pairing && code === pairing.sixDigitCode) await succeed();
      else fail(t("unlock.codeMismatch"));
    } catch (caught) {
      fail(toDaemonClientError(caught).message);
    } finally {
      setBusy(false);
    }
  };

  const resume = async (): Promise<void> => {
    if (busy) return;
    setBusy(true);
    try {
      if (await resumeServerSession()) await succeed();
      else fail(t("unlock.sessionExpired"));
    } finally {
      setBusy(false);
    }
  };

  return createPortal(
    <div role="dialog" aria-modal="true" aria-labelledby={titleId} className="pcr-sunlit fixed inset-0 z-[60] grid place-items-center overflow-y-auto bg-vellum p-4">
      <GuildPanel as="div" variant="parchment" padding="lg" className="w-[min(420px,100%)] shadow-2xl" bodyClassName="flex flex-col gap-4">
        <div className="flex items-start gap-3">
          <GuildAssetIcon name="shield" size={52} />
          <div className="min-w-0 flex-1">
            <h1 id={titleId} className="pcr-display text-[20px] text-ink">{t("unlock.title")}</h1>
            <p className="text-[12.5px] leading-snug text-ink-soft">{live ? t("unlock.subtitle") : t("unlock.previewSubtitle")}</p>
          </div>
          <GuildButton size="xs" variant="ghost" lang={locale === "en" ? "zh-CN" : "en"} onClick={() => setLocale(locale === "en" ? "zh-CN" : "en")}>
            {locale === "en" ? "中文" : "EN"}
          </GuildButton>
        </div>
        {live ? null : (
          <div role="note" className="flex flex-col gap-1 rounded-xl border-2 border-lavender/60 bg-lavender/10 px-3 py-2">
            <GuildBadge size="sm" tone="lavender" variant="solid" className="self-start">
              {transportMode === "demo" ? t("settings.companion.demoBadge") : t("unlock.previewBadge")}
            </GuildBadge>
            <p className="text-[12px] text-ink-soft">{t("unlock.previewNote")}</p>
          </div>
        )}
        {resumable ? (
          <GuildButton variant="mint" block leadingIcon={<RefreshCw />} loading={busy} onClick={() => void resume()}>
            {t("unlock.resume")}
          </GuildButton>
        ) : null}
        <form className="flex flex-col gap-3" {...ime.compositionHandlers} onSubmit={ime.guardSubmit(() => void enroll())}>
          <p className="flex items-center gap-1.5 text-[12.5px] font-bold text-ink-soft">
            <Smartphone size={14} aria-hidden="true" />
            {t("unlock.mode.enroll")}
          </p>
          <GuildTextField
            data-autofocus
            autoFocus
            type="password"
            autoComplete="current-password"
            label={t("companion.password")}
            leadingIcon={<KeyRound size={14} />}
            value={passphrase}
            onValueChange={setPassphrase}
          />
          <GuildTextField
            label={t("settings.companion.pairing.code")}
            inputMode="numeric"
            autoComplete="one-time-code"
            maxLength={6}
            mono
            placeholder="000000"
            value={code}
            onValueChange={(value) => setCode(value.replace(/\D/g, "").slice(0, 6))}
            fieldClassName="text-center text-[22px] tracking-[0.4em]"
          />
          {live ? (
            <GuildTextField
              size="sm"
              mono
              label={t("unlock.challenge")}
              description={challengeFromLocation() ? t("unlock.challengeReady") : t("unlock.scanFirst")}
              value={challengeId}
              maxLength={128}
              onValueChange={setChallengeId}
            />
          ) : null}
          <GuildTextField size="sm" label={t("unlock.deviceLabel")} value={label} maxLength={48} onValueChange={setLabel} />
          {error ? <p role="alert" className="text-[12.5px] font-bold text-rose-deep">{error}</p> : null}
          <GuildButton type="submit" variant="gold" size="lg" block leadingIcon={<LockKeyholeOpen />} loading={busy} disabled={!passphrase || coolingDown}>
            {t("unlock.enroll")}
          </GuildButton>
        </form>
        {live ? null : (
          <GuildButton size="sm" variant="ghost" leadingIcon={<X />} onClick={() => setCompanionLockPreview(false)} className="self-center">
            {t("unlock.exitPreview")}
          </GuildButton>
        )}
      </GuildPanel>
    </div>,
    document.body,
  );
}
