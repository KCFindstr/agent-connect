/**
 * Globe language picker: a HUD orb (desktop) or compact top-bar button (Pocket, unlock gate) opening a
 * compact `GuildMenu` popover of every registry locale.
 */
import { Globe } from "lucide-react";
import type { ReactElement } from "react";
import { useId, useRef, useState } from "react";

import { LOCALE_REGISTRY, localeDescriptor, useI18n } from "../../i18n";
import { selectLocale } from "../../stores";
import { GuildButton, GuildMenu, GuildTooltip } from "../../ui";
import { HudOrbButton } from "./HudOrbButton";

export type LanguageMenuVariant = "hud" | "compact";

export interface LanguageMenuProps {
  /** `hud`: flat parchment toolbar orb. `compact`: small ghost button for top bars. */
  variant?: LanguageMenuVariant;
}

export function LanguageMenu({ variant = "hud" }: LanguageMenuProps): ReactElement {
  const { t, locale } = useI18n();
  const menuId = useId();
  const triggerRef = useRef<HTMLButtonElement>(null);
  const [open, setOpen] = useState(false);
  const label = `${t("hud.language.choose")} · ${localeDescriptor(locale).nativeName}`;

  const triggerProps = {
    ref: triggerRef,
    "aria-haspopup": "menu" as const,
    "aria-expanded": open,
    "aria-controls": open ? menuId : undefined,
    onClick: () => setOpen((current) => !current),
  };

  return (
    <>
      {variant === "hud" ? (
        <HudOrbButton label={label} icon={Globe} {...triggerProps} />
      ) : (
        <GuildTooltip content={label} side="bottom">
          <GuildButton size="sm" variant="ghost" iconOnly aria-label={label} {...triggerProps}>
            <Globe />
          </GuildButton>
        </GuildTooltip>
      )}
      <GuildMenu
        id={menuId}
        open={open}
        onClose={() => setOpen(false)}
        anchorRef={triggerRef}
        align="end"
        restoreFocusOnSelect
        label={t("settings.language")}
        items={[
          { kind: "title", id: "title", label: t("settings.language") },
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
        ]}
      />
    </>
  );
}
