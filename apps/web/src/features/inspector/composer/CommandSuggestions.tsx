/** `/` Command Registry popover: native spelling, source, exec class, availability pills, arg hint. */
import type { CommandCatalog, CommandEntry, CommandExecClass } from "@acr/shared-types";
import { Type } from "lucide-react";
import type { ReactElement } from "react";

import { useI18n } from "../../../i18n";
import type { JewelTone } from "../../../ui";
import { GuildBadge, GuildButton, cx } from "../../../ui";

const EXEC_TONE: Readonly<Record<CommandExecClass, JewelTone>> = {
  passthrough: "mint",
  mapped_rpc: "sky",
  guild_reimplemented: "gold",
  pty_only: "lavender",
  blocked: "rose",
};

export interface CommandSuggestionsProps {
  listId: string;
  items: readonly CommandEntry[];
  catalog: CommandCatalog | null;
  activeIndex: number;
  onHover: (index: number) => void;
  onPick: (entry: CommandEntry) => void;
  onSendPlain: () => void;
}

function CommandRow({ entry, cachedCatalog }: { entry: CommandEntry; cachedCatalog: boolean }): ReactElement {
  const { t } = useI18n();
  const cached = cachedCatalog || entry.availability === "cached_offline";
  return (
    <>
      <div className="flex min-w-0 items-center gap-2">
        <code className="font-mono text-[13px] font-extrabold text-ink">{entry.nativeSpelling}</code>
        {entry.argHint ? <code className="truncate font-mono text-[11.5px] text-ink-muted">{entry.argHint}</code> : null}
        <span className="ms-auto flex flex-none items-center gap-1">
          <GuildBadge size="sm" tone={EXEC_TONE[entry.execClass]}>
            {t(`command.exec.${entry.execClass}`)}
          </GuildBadge>
          <GuildBadge size="sm" tone="neutral" variant="outline">
            {t(`palette.source.${entry.source}`)}
          </GuildBadge>
        </span>
      </div>
      <div className="flex min-w-0 flex-wrap items-center gap-1 text-[12px] text-ink-soft">
        <span className="min-w-0 truncate">{entry.description ?? entry.displayName}</span>
        {cached ? <GuildBadge size="sm" tone="gold" variant="outline">{t("command.cached")}</GuildBadge> : null}
        {entry.unverified ? <GuildBadge size="sm" tone="gold" variant="outline">{t("palette.unverified")}</GuildBadge> : null}
        {entry.availability === "desktop_only" ? (
          <GuildBadge size="sm" tone="lavender" variant="outline">{t("palette.availability.desktop_only")}</GuildBadge>
        ) : null}
        {entry.availability === "unavailable" ? (
          <GuildBadge size="sm" tone="rose" variant="outline">{t("palette.availability.unavailable")}</GuildBadge>
        ) : null}
        {entry.hasShellPreExec ? <GuildBadge size="sm" tone="rose" variant="outline">{t("command.shellPreExec")}</GuildBadge> : null}
      </div>
    </>
  );
}

export function CommandSuggestions({
  listId,
  items,
  catalog,
  activeIndex,
  onHover,
  onPick,
  onSendPlain,
}: CommandSuggestionsProps): ReactElement {
  const { t } = useI18n();
  return (
    <div className="pcr-panel pcr-panel--glass absolute inset-x-0 bottom-full z-10 mb-2 overflow-hidden">
      <div className="pcr-panel-body flex items-center gap-2 border-b-2 border-gold/40 px-3 py-1.5">
        <span className="pcr-display text-[12px] text-ink-soft">{t("composer.commands.title")}</span>
        {catalog?.cached ? <span className="text-[11px] text-ink-muted">{t("palette.cachedCatalog")}</span> : null}
        <GuildButton size="xs" variant="ghost" className="ms-auto" leadingIcon={<Type />} onMouseDown={(event) => event.preventDefault()} onClick={onSendPlain}>
          {t("composer.sendPlain")}
        </GuildButton>
      </div>
      <ul id={listId} role="listbox" aria-label={t("composer.commands.title")} className="pcr-panel-body pcr-scroll max-h-[min(18rem,var(--menu-room,calc(100dvh-11rem)))] overflow-y-auto p-1">
        {catalog === null ? <li className="px-3 py-2 text-[13px] text-ink-muted">{t("composer.commands.loading")}</li> : null}
        {catalog !== null && items.length === 0 ? (
          <li className="px-3 py-2 text-[13px] text-ink-muted">{t("composer.commands.empty")}</li>
        ) : null}
        {items.map((entry, index) => (
          <li
            key={entry.commandId}
            id={`${listId}-${index}`}
            role="option"
            aria-selected={index === activeIndex}
            onMouseEnter={() => onHover(index)}
            onMouseDown={(event) => event.preventDefault()}
            onClick={() => onPick(entry)}
            className={cx(
              "flex cursor-pointer flex-col gap-0.5 rounded-xl px-3 py-1.5",
              index === activeIndex ? "bg-gold/20" : "hover:bg-vellum",
              entry.availability === "unavailable" && "opacity-70",
            )}
          >
            <CommandRow entry={entry} cachedCatalog={catalog?.cached ?? false} />
          </li>
        ))}
      </ul>
    </div>
  );
}
