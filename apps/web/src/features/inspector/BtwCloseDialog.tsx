/** Asks before a `/btw` side chat with questions is closed, because it cannot be opened again. */
import type { ReactElement } from "react";

import { useI18n } from "../../i18n";
import { useBtwStore } from "../../stores";
import { GuildButton, GuildModal } from "../../ui";

export function BtwCloseDialog(): ReactElement {
  const { t } = useI18n();
  const open = useBtwStore((state) => state.closing !== null);
  const title = useBtwStore((state) => (state.closing === null ? "" : (state.byId[state.closing]?.title ?? "")));
  const answer = useBtwStore((state) => state.answerClose);
  return (
    <GuildModal
      open={open}
      onClose={() => answer(false)}
      size="sm"
      title={t("btw.close.title")}
      footer={
        <div className="flex w-full flex-wrap justify-end gap-2">
          <GuildButton variant="ghost" onClick={() => answer(false)}>{t("common.cancel")}</GuildButton>
          <GuildButton variant="rose" onClick={() => answer(true)}>{t("btw.close.confirm")}</GuildButton>
        </div>
      }
    >
      {title ? <p className="mb-1 line-clamp-2 text-sm font-bold break-words text-ink">{title}</p> : null}
      <p className="text-sm text-ink">{t("btw.close.body")}</p>
    </GuildModal>
  );
}
