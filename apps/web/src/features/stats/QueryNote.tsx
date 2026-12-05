/** "Loading" or the reason a question to the daemon failed, with a way to ask again. */
import type { ReactElement } from "react";

import { useI18n } from "../../i18n";
import { GuildButton } from "../../ui";

export function QueryNote({ loading, error, onRetry }: { loading: boolean; error: string | null; onRetry: () => void }): ReactElement | null {
  const { t } = useI18n();
  if (error) {
    return (
      <div role="alert" className="flex flex-wrap items-center justify-between gap-2 rounded-xl border-2 border-rose/50 bg-parchment-elevated px-3 py-2">
        <p className="min-w-0 flex-1 text-[12.5px] font-semibold text-ink">{error}</p>
        <GuildButton size="xs" variant="ghost" loading={loading} onClick={onRetry}>{t("common.retry")}</GuildButton>
      </div>
    );
  }
  return loading ? <p className="py-4 text-center text-[12.5px] text-ink-muted">{t("common.loading")}</p> : null;
}
