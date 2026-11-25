/**
 * Companion passphrase: masked entry + confirmation with a reveal toggle. On the desktop app the
 * passphrase goes straight to the daemon (`set_companion_passphrase`, Argon2id there) and the badge
 * flips only on the daemon's acknowledgement; the Demo Sandbox simulates this and says so; other
 * connections cannot administer it. The plaintext lives only in this form and is wiped on submit.
 */
import { Eye, EyeOff, KeyRound, LockKeyhole } from "lucide-react";
import type { ReactElement } from "react";
import { useState } from "react";

import { useImeGuard } from "../../../hooks";
import { useI18n } from "../../../i18n";
import { useCompanionConfigStore } from "../../../stores";
import { GuildBadge, GuildButton, GuildTextField, pushToast } from "../../../ui";
import { SettingsSection } from "../SettingsSection";
import { CompanionAdminBadge, CompanionAdminNote, useCompanionAdminMode } from "./adminMode";

const MIN_LENGTH = 12;

export function PassphraseCard(): ReactElement {
  const { t } = useI18n();
  const ime = useImeGuard();
  const mode = useCompanionAdminMode();
  const configured = useCompanionConfigStore((state) => state.config.passwordConfigured);
  const submitPassphrase = useCompanionConfigStore((state) => state.submitPassphrase);
  const [passphrase, setPassphrase] = useState("");
  const [confirm, setConfirm] = useState("");
  const [revealed, setRevealed] = useState(false);
  const [attempted, setAttempted] = useState(false);
  const [busy, setBusy] = useState(false);
  const available = mode !== "unavailable";
  const tooShort = passphrase.length > 0 && passphrase.length < MIN_LENGTH;
  const mismatch = confirm.length > 0 && confirm !== passphrase;
  const valid = passphrase.length >= MIN_LENGTH && confirm === passphrase;

  const submit = async (): Promise<void> => {
    setAttempted(true);
    if (!valid || busy || !available) return;
    const secret = passphrase;
    // Wipe the form immediately; the only copy left is the one in flight to the daemon.
    setPassphrase("");
    setConfirm("");
    setRevealed(false);
    setBusy(true);
    const ok = await submitPassphrase(secret);
    setBusy(false);
    setAttempted(false);
    if (ok) {
      pushToast({
        tone: "success",
        title: t("settings.companion.passphrase.saved"),
        message: mode === "demo" ? t("settings.companion.demoNote") : t("settings.companion.passphrase.savedHint"),
      });
    }
  };

  const reveal = (
    <GuildButton size="xs" variant="ghost" iconOnly aria-label={revealed ? t("approvals.questions.hide") : t("approvals.questions.reveal")} aria-pressed={revealed} onClick={() => setRevealed((value) => !value)}>
      {revealed ? <EyeOff /> : <Eye />}
    </GuildButton>
  );

  return (
    <SettingsSection
      title={t("companion.password")}
      description={t("settings.companion.passphrase.subtitle")}
      icon={<KeyRound size={16} />}
      actions={
        <span className="flex flex-wrap items-center gap-1">
          <CompanionAdminBadge mode={mode} />
          <GuildBadge size="sm" tone={configured ? "mint" : mode === "daemon" ? "gold" : "rose"} variant="solid" icon={<LockKeyhole size={11} strokeWidth={3} />}>
            {configured ? t("companion.passwordSet") : mode === "daemon" ? t("companion.passwordUnconfirmed") : t("companion.passwordMissing")}
          </GuildBadge>
        </span>
      }
    >
      <CompanionAdminNote mode={mode} />
      <form className="grid gap-2 sm:grid-cols-2" autoComplete="off" {...ime.compositionHandlers} onSubmit={ime.guardSubmit(() => void submit())}>
        <GuildTextField
          type={revealed ? "text" : "password"}
          autoComplete="new-password"
          disabled={!available || busy}
          label={configured ? t("settings.companion.passphrase.new") : t("settings.companion.passphrase.label")}
          value={passphrase}
          onValueChange={setPassphrase}
          trailing={reveal}
          error={tooShort || (attempted && passphrase.length < MIN_LENGTH) ? t("settings.companion.passphrase.tooShort", { count: MIN_LENGTH }) : null}
        />
        <GuildTextField
          type={revealed ? "text" : "password"}
          autoComplete="new-password"
          disabled={!available || busy}
          label={t("settings.companion.passphrase.confirm")}
          value={confirm}
          onValueChange={setConfirm}
          error={mismatch ? t("settings.companion.passphrase.mismatch") : null}
        />
        <div className="flex flex-wrap items-center gap-2 sm:col-span-2">
          <GuildButton type="submit" size="sm" variant="gold" leadingIcon={<KeyRound />} loading={busy} disabled={!valid || !available}>
            {configured ? t("settings.companion.passphrase.change") : t("settings.companion.passphrase.set")}
          </GuildButton>
          <span className="text-[11.5px] text-ink-muted">
            {mode === "daemon" ? t("settings.companion.passphrase.argon") : mode === "demo" ? t("settings.companion.passphrase.demoHint") : t("settings.companion.adminPending")}
          </span>
        </div>
      </form>
    </SettingsSection>
  );
}
