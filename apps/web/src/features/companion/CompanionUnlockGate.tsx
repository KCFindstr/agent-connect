/** Sign in or resume a Companion session using either a restricted one-time pairing link or the host passphrase. Desktop and Demo use the same screen as a preview. */
import { Eye, EyeOff, KeyRound, LockKeyholeOpen, Smartphone, X } from "lucide-react";
import type { ReactElement } from "react";
import { useCallback, useEffect, useId, useState } from "react";
import { createPortal } from "react-dom";

import { useImeGuard, useRegisterFocusScope } from "../../hooks";
import { useI18n } from "../../i18n";
import { rejectionMessage, toDaemonClientError } from "../../services";
import { useGuildStore, useUiStore } from "../../stores";
import { GuildAssetIcon, GuildBadge, GuildButton, GuildPanel, GuildTextField } from "../../ui";
import { LanguageMenu } from "../hud/LanguageMenu";
import { useNow } from "../shared/useNow";
import {
  accessModeFromLocation,
  challengeFromLocation,
  clearPairingLink,
  enrollThisDevice,
  pairingCodeFromLocation,
  resumeServerSession,
} from "./unlockFlow";

const MAX_ATTEMPTS = 5;
const COOLDOWN_MS = 30_000;

export function CompanionUnlockGate(): ReactElement {
  const { t } = useI18n();
  const titleId = useId();
  const now = useNow(1000);
  const ime = useImeGuard();
  useRegisterFocusScope("modal", true);
  const transportMode = useGuildStore((state) => state.transportMode);
  const rehydrate = useGuildStore((state) => state.rehydrate);
  const setCompanionUnlocked = useUiStore((state) => state.setCompanionUnlocked);
  const setCompanionLockPreview = useUiStore((state) => state.setCompanionLockPreview);
  const live = transportMode === "companion";
  const [passphrase, setPassphrase] = useState("");
  const [revealed, setRevealed] = useState(false);
  const [rememberMe, setRememberMe] = useState(true);
  const [challengeId, setChallengeId] = useState<string | null>(() => (live ? challengeFromLocation() : null));
  const [pairingCode, setPairingCode] = useState<string | null>(() => (live ? pairingCodeFromLocation() : null));
  const [accessMode, setAccessMode] = useState<"pocket" | "desktop" | null>(() => (live ? accessModeFromLocation() : null));
  const [label, setLabel] = useState(() => t("unlock.defaultDevice"));
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [failures, setFailures] = useState(0);
  const [cooldownUntil, setCooldownUntil] = useState(0);
  const coolingDown = cooldownUntil > now;
  const oneTimeRestricted = Boolean(live && challengeId && pairingCode);
  const [resuming, setResuming] = useState(live && challengeId === null);

  const fail = (message: string, countAttempt: boolean): void => {
    setError(message);
    setPassphrase("");
    setRevealed(false);
    if (!countAttempt) return;
    const next = failures + 1;
    setFailures(next);
    if (next >= MAX_ATTEMPTS) {
      setFailures(0);
      setCooldownUntil(Date.now() + COOLDOWN_MS);
      setError(t("unlock.cooldown", { seconds: COOLDOWN_MS / 1000 }));
    }
  };

  const succeed = useCallback(async (): Promise<void> => {
    setPassphrase("");
    setRevealed(false);
    setError(null);
    // Start rehydration first: it synchronously leaves the `unauthorized` state, so the App's re-lock
    // effect cannot observe "unlocked while still rejected" in between.
    const rehydrated = live ? rehydrate() : Promise.resolve();
    setCompanionUnlocked(true);
    await rehydrated;
  }, [live, rehydrate, setCompanionUnlocked]);

  useEffect(() => {
    if (!live || challengeId !== null || !resuming) return;
    let active = true;
    void resumeServerSession().then(async (resumed) => {
      if (!active) return;
      setResuming(false);
      if (resumed) await succeed();
    }).catch(() => {
      if (active) setResuming(false);
    });
    return () => { active = false; };
  }, [live, challengeId, resuming, succeed]);

  const switchToPassphrase = (): void => {
    clearPairingLink();
    setChallengeId(null);
    setPairingCode(null);
    setError(null);
  };

  const enroll = async (): Promise<void> => {
    if (busy || coolingDown) return;
    if (!oneTimeRestricted && !passphrase) return;
    setBusy(true);
    try {
      if (live) {
        await enrollThisDevice({
          passphrase: oneTimeRestricted ? "" : passphrase,
          ...(challengeId ? { challengeId } : {}),
          ...(pairingCode ? { pairingCode } : {}),
          accessMode,
          deviceLabel: label.trim() || t("unlock.defaultDevice"),
          rememberMe: oneTimeRestricted ? true : rememberMe,
        });
        setChallengeId(null);
        setPairingCode(null);
        setAccessMode(null);
        await succeed();
        return;
      }
      // Preview: rehearses the unlock flow locally without sending anything to the daemon.
      await succeed();
    } catch (caught) {
      const rejection = toDaemonClientError(caught);
      if (live && rejection.code === "CONFLICT" && challengeId !== null) {
        clearPairingLink();
        setChallengeId(null);
        setPairingCode(null);
        setError(t("unlock.newCode"));
      } else {
        // Network/5xx outages (`SERVICE_UNAVAILABLE`) should never lock the user out with attempt cooldowns.
        const countAttempt = rejection.code !== "SERVICE_UNAVAILABLE";
        fail(rejectionMessage(rejection), countAttempt);
      }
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
            <h1 id={titleId} className="pcr-display text-[20px] text-ink">
              {oneTimeRestricted ? t("unlock.oneTimeTitle") : t("unlock.title")}
            </h1>
            <p className="text-[12.5px] leading-snug text-ink-soft">
              {live
                ? oneTimeRestricted
                  ? t("unlock.oneTimeSubtitle")
                  : t("unlock.subtitle")
                : t("unlock.previewSubtitle")}
            </p>
          </div>
          <LanguageMenu variant="compact" />
        </div>
        {live ? null : (
          <div role="note" className="flex flex-col gap-1 rounded-xl border-2 border-lavender/60 bg-lavender/10 px-3 py-2">
            <GuildBadge size="sm" tone="lavender" variant="solid" className="self-start">
              {transportMode === "demo" ? t("settings.companion.demoBadge") : t("unlock.previewBadge")}
            </GuildBadge>
            <p className="text-[12px] text-ink-soft">{t("unlock.previewNote")}</p>
          </div>
        )}
        {resuming ? (
          <p className="text-[12.5px] text-ink-soft" role="status">{t("unlock.resuming")}</p>
        ) : (
          <form className="flex flex-col gap-3" {...ime.compositionHandlers} onSubmit={ime.guardSubmit(() => void enroll())}>
            {oneTimeRestricted ? null : (
              <GuildTextField
                data-autofocus
                autoFocus
                type={revealed ? "text" : "password"}
                autoComplete="current-password"
                label={t("companion.password")}
                leadingIcon={<KeyRound size={14} />}
                trailing={
                  <GuildButton
                    size="xs"
                    variant="ghost"
                    iconOnly
                    aria-label={revealed ? t("approvals.questions.hide") : t("approvals.questions.reveal")}
                    aria-pressed={revealed}
                    onClick={() => setRevealed((value) => !value)}
                  >
                    {revealed ? <EyeOff /> : <Eye />}
                  </GuildButton>
                }
                value={passphrase}
                onValueChange={setPassphrase}
              />
            )}
            <GuildTextField size="sm" label={t("unlock.deviceLabel")} value={label} maxLength={48} onValueChange={setLabel} />
            {oneTimeRestricted ? null : (
              <label className="flex cursor-pointer items-start gap-2 rounded-xl border border-gold/45 bg-parchment-elevated/70 px-3 py-2 select-none">
                <input
                  type="checkbox"
                  checked={rememberMe}
                  onChange={(event) => setRememberMe(event.target.checked)}
                  className="mt-0.5 size-4 flex-none cursor-pointer rounded accent-sky focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-sky/50"
                />
                <span className="flex min-w-0 flex-1 flex-col gap-0.5">
                  <span className="text-[12.5px] font-bold text-ink">{t("unlock.rememberMe")}</span>
                  <span className="text-[11px] leading-snug text-ink-muted">{t("unlock.rememberMeHint")}</span>
                </span>
              </label>
            )}
            {error ? <p role="alert" className="text-[12.5px] font-bold text-rose-deep">{error}</p> : null}
            <GuildButton
              type="submit"
              variant={oneTimeRestricted ? "sky" : "gold"}
              size="lg"
              block
              leadingIcon={oneTimeRestricted ? <Smartphone /> : <LockKeyholeOpen />}
              loading={busy}
              disabled={(!oneTimeRestricted && !passphrase) || coolingDown}
            >
              {oneTimeRestricted ? t("unlock.pairPocket") : t("unlock.unlock")}
            </GuildButton>
            {oneTimeRestricted ? (
              <GuildButton type="button" size="xs" variant="ghost" onClick={switchToPassphrase} className="self-center">
                {t("unlock.usePassphraseInstead")}
              </GuildButton>
            ) : null}
          </form>
        )}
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
