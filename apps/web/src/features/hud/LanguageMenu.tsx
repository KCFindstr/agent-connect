/** Language picker: the registry locales as menu rows, plus the globe button that opens them in top bars. */
import { Globe } from "lucide-react";
import type { ReactElement } from "react";
import { useId, useRef, useState } from "react";

import { LOCALE_REGISTRY, localeDescriptor, useI18n } from "../../i18n";
import { selectLocale } from "../../stores";
import type { GuildMenuEntry } from "../../ui";
import { GuildButton, GuildMenu, GuildTooltip } from "../../ui";

/** A titled radio group with every registry locale, for any menu. */
export function useLanguageMenuEntries(): GuildMenuEntry[] {
  const { t, locale } = useI18n();
  return [
    { kind: "title", id: "language", label: t("settings.language") },
    ...LOCALE_REGISTRY.map((descriptor) => ({
      kind: "radio" as const,
      id: descriptor.code,
      code: descriptor.shortLabel,
      label: descriptor.nativeName,
      lang: descriptor.code,
      dir: descriptor.dir,
      selected: descriptor.code === locale,
      onSelect: () => selectLocale(descriptor.code),
    })),
  ];
}

/** Globe button for compact top bars (Pocket, unlock gate). */
export function LanguageMenu(): ReactElement {
  const { t, locale } = useI18n();
  const menuId = useId();
  const triggerRef = useRef<HTMLButtonElement>(null);
  const [open, setOpen] = useState(false);
  const entries = useLanguageMenuEntries();
  const label = `${t("hud.language.choose")} · ${localeDescriptor(locale).nativeName}`;

  return (
    <>
      <GuildTooltip content={label} side="bottom">
        <GuildButton
          ref={triggerRef}
          size="sm"
          variant="ghost"
          iconOnly
          aria-label={label}
          aria-haspopup="menu"
          aria-expanded={open}
          aria-controls={open ? menuId : undefined}
          onClick={() => setOpen((current) => !current)}
        >
          <Globe />
        </GuildButton>
      </GuildTooltip>
      <GuildMenu
        id={menuId}
        open={open}
        onClose={() => setOpen(false)}
        anchorRef={triggerRef}
        align="end"
        restoreFocusOnSelect
        label={t("settings.language")}
        items={entries}
      />
    </>
  );
}
