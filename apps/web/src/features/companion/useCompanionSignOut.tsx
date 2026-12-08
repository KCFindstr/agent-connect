import { LogOut } from "lucide-react";
import { useState } from "react";

import { useI18n } from "../../i18n";
import { toDaemonClientError } from "../../services";
import { useUiStore } from "../../stores";
import { GuildButton, GuildModal } from "../../ui";
import { signOutThisTab } from "./unlockFlow";

export function useCompanionSignOut() {
  const { t } = useI18n();
  const [open, setOpen] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const ask = (): void => {
    setError(null);
    setOpen(true);
  };
  const cancel = (): void => { if (!busy) setOpen(false); };
  const confirm = async (): Promise<void> => {
    setBusy(true);
    setError(null);
    try {
      await signOutThisTab();
      setOpen(false);
      useUiStore.getState().setCompanionUnlocked(false);
    } catch (caught) {
      setError(toDaemonClientError(caught).message);
    } finally {
      setBusy(false);
    }
  };

  const dialog = <GuildModal open={open} onClose={cancel} size="sm" tone="rose" title={t("pocket.signOutTitle")}
    footer={
      <div className="flex w-full flex-wrap justify-end gap-2">
        <GuildButton variant="ghost" disabled={busy} onClick={cancel}>{t("common.cancel")}</GuildButton>
        <GuildButton variant="rose" leadingIcon={<LogOut />} loading={busy} onClick={() => void confirm()}>{t("pocket.signOut")}</GuildButton>
      </div>
    }
  >
    <p className="text-sm text-ink">{t("pocket.signOutWarning")}</p>
    {error ? <p role="alert" className="mt-2 text-sm text-rose-deep">{error}</p> : null}
  </GuildModal>;

  return { ask, dialog };
}
