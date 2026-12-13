/** Confirmation dialog offered on remote connections when switching UI language while host agent language differs. */
import { Globe } from "lucide-react";
import type { ReactElement } from "react";

import { localeDescriptor, useI18n } from "../../i18n";
import { confirmRemoteLocaleSync, dismissRemoteLocaleSync, useRemoteLocalePromptStore } from "../../stores/localeActions";
import { GuildButton, GuildModal } from "../../ui";

export function RemoteLocaleSyncModal(): ReactElement {
  const { t } = useI18n();
  const pending = useRemoteLocalePromptStore((state) => state.pending);
  const nextLabel = pending ? localeDescriptor(pending.next).nativeName : "";
  const currentLabel = pending ? localeDescriptor(pending.currentBackend).nativeName : "";

  return (
    <GuildModal
      open={pending !== null}
      onClose={dismissRemoteLocaleSync}
      size="sm"
      tone="sky"
      emblem={<Globe size={18} aria-hidden="true" />}
      title={t("locale.remoteSync.title")}
      footer={
        <div className="flex flex-wrap items-center justify-end gap-2">
          <GuildButton size="sm" variant="ghost" onClick={dismissRemoteLocaleSync}>
            {t("locale.remoteSync.deviceOnly")}
          </GuildButton>
          <GuildButton size="sm" variant="sky" onClick={confirmRemoteLocaleSync}>
            {t("locale.remoteSync.updateHost", { next: nextLabel })}
          </GuildButton>
        </div>
      }
    >
      <p className="text-[13.5px] leading-relaxed text-ink">
        {t("locale.remoteSync.body", { next: nextLabel, current: currentLabel })}
      </p>
    </GuildModal>
  );
}
