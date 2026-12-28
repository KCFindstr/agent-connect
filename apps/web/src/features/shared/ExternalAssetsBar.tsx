import { Globe, ShieldAlert } from "lucide-react";
import type { ReactElement } from "react";

import { useI18n } from "../../i18n";
import { GuildButton } from "../../ui";

/** Subtle inline bar offering the 1-click external HTTPS opt-in for untrusted HTML previews. */
export function ExternalAssetsBar({ busy, onAllow }: { busy: boolean; onAllow: () => void }): ReactElement {
  const { t } = useI18n();
  return (
    <div
      role="note"
      className="flex flex-wrap items-center gap-x-2 gap-y-1 rounded-lg border border-amber/45 bg-amber/10 px-2 py-0.5 text-[11.5px] leading-snug text-ink-soft"
    >
      <ShieldAlert size={13} aria-hidden="true" className="flex-none text-amber-deep" />
      <span className="min-w-0 flex-1">{t("richOutput.html.externalBlockedHint")}</span>
      <GuildButton size="xs" variant="ghost" leadingIcon={<Globe />} loading={busy} disabled={busy} onClick={onAllow}>
        {t("richOutput.html.loadExternalHttps")}
      </GuildButton>
    </div>
  );
}
