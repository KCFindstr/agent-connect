/** The `/btw` side chats that went along with a sent message. The message does not keep them open. */
import type { ChatBtwMention } from "@acr/shared-types";
import { AtSign } from "lucide-react";
import type { ReactElement } from "react";

import { useI18n } from "../../i18n";
import { openBtw, useBtwStore } from "../../stores";

export function SentBtwMentions({ mentions = [] }: { mentions?: readonly ChatBtwMention[] }): ReactElement | null {
  const { t } = useI18n();
  // Until the open side chats are known, a click could not tell a closed one from one still to load.
  const listed = useBtwStore((state) => state.listed);
  if (mentions.length === 0) return null;
  return (
    <ul aria-label={t("btw.list")} className="flex min-w-0 max-w-full flex-wrap justify-end gap-1.5">
      {mentions.map(({ btwId, title }) => {
        const name = title || t("btw.title");
        return (
          <li key={btwId} className="flex min-w-0 max-w-full">
            <button
              type="button"
              disabled={!listed}
              title={t("composer.chips.open", { name })}
              onClick={() => openBtw(btwId)}
              className="inline-flex h-7 min-w-0 max-w-full items-center gap-1.5 rounded-pill border-[1.5px] border-gold/60 bg-parchment-elevated px-2 text-[12px] font-bold text-ink-soft enabled:cursor-pointer enabled:hover:border-gold-deep enabled:hover:text-ink focus-visible:outline-2 focus-visible:outline-sky"
            >
              <AtSign size={13} aria-hidden="true" className="flex-none" />
              <span className="min-w-0 truncate">{name}</span>
            </button>
          </li>
        );
      })}
    </ul>
  );
}
