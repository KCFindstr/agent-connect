/** Repository config audit alert: the project's agent settings files changed (or became unreadable) since they were last accepted. */
import type { ProjectPod } from "@acr/shared-types";
import { ShieldAlert } from "lucide-react";
import type { ReactElement } from "react";
import { useState } from "react";

import { useI18n } from "../../i18n";
import { useGuildStore } from "../../stores";
import { GuildButton } from "../../ui";

export function ProjectSettingsNotice({ pod }: { pod: ProjectPod }): ReactElement | null {
  const { t, locale } = useI18n();
  const canAccept = useGuildStore((state) => state.capabilities.acceptProjectSettingsChange);
  const accept = useGuildStore((state) => state.acceptProjectSettings);
  const [busy, setBusy] = useState(false);
  const settings = pod.projectSettings;
  if (settings?.state !== "changed") return null;

  const hash = settings.currentHash;
  const files = new Intl.ListFormat(locale).format(settings.files);
  const review = async (expectedHash: string): Promise<void> => {
    setBusy(true);
    try {
      await accept(pod.id, expectedHash);
    } finally {
      setBusy(false);
    }
  };

  return (
    <div role="status" className="flex flex-wrap items-center gap-2 rounded-2xl border-2 border-gold/50 bg-vellum/55 px-3 py-2">
      <ShieldAlert size={16} aria-hidden="true" className="flex-none text-oak" />
      <p className="min-w-0 flex-1 basis-56 break-words text-[12.5px] leading-snug text-ink">
        {hash === null ? t("showcase.projectSettings.unreadable") : t("showcase.projectSettings.changed")}
        {files ? <> <span className="font-mono">{files}</span></> : null}
      </p>
      {canAccept && hash !== null ? (
        <GuildButton size="xs" variant="gold" loading={busy} onClick={() => void review(hash)}>
          {t("showcase.projectSettings.accept")}
        </GuildButton>
      ) : null}
    </div>
  );
}
